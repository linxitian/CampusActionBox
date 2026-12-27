"""Build the immutable calendar, retained workload and schedulable units for one revision."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import TypeAlias

from ..boundary import Failure, stale
from ..config import MAX_HORIZON
from ..dto import Block, Item, PlanRequest, SessionPolicy, Snapshot, Step
from .ordering import priority, topology
from .timebox import (
    LIVE,
    Span,
    check,
    course_blocks,
    exact,
    intersect,
    local,
    lower,
    merge,
    subtract,
    upper,
    zone,
)

PREFERENCE_MINUTES = 15  # weight 80 offsets 20 hours, never a hard constraint

Key: TypeAlias = tuple[str, str | None]
Window: TypeAlias = tuple[int, int, int]


def _past_deadline(block: Block, item: Item | None, step: Step | None) -> bool:
    return any(owner and owner.deadlineAt and block.endAt > owner.deadlineAt for owner in (item, step))


def restore_deadline_locks(before: Snapshot, after: Snapshot) -> None:
    """A relaxed deadline may restore work before a draft is solved. Preserve other collisions."""
    blocked = [
        block for block in before.blocks if block.status == "BLOCKED" and block.mobility == "LOCKED"
    ]
    if not blocked:
        return
    items = {item.id: item for item in before.items}
    steps = {step.id: step for step in before.steps}
    late = {
        block.id
        for block in blocked
        if _past_deadline(block, items.get(block.itemId), steps.get(block.stepId))
    }
    candidates = [
        block
        for block in after.blocks
        if block.id in late
        and block.status == "BLOCKED"
        and block.mobility == "LOCKED"
        and block.endAt > after.now
    ]
    if not candidates:
        return
    items = {item.id: item for item in after.items}
    steps = {step.id: step for step in after.steps}
    busy = [
        block
        for block in after.blocks
        if block.status in ("BLOCKED", "ACTIVE") and block.mobility in ("LOCKED", "IMMUTABLE")
    ]
    busy.extend(course_blocks(after, lower(after.now), max(upper(block.endAt) for block in candidates)))
    for block in candidates:
        if _past_deadline(block, items.get(block.itemId), steps.get(block.stepId)):
            continue
        start = max(block.startAt, after.now)
        if not any(
            other is not block and other.startAt < block.endAt and start < other.endAt for other in busy
        ):
            block.status = "ACTIVE"


@dataclass
class Unit:
    key: Key
    remaining: int
    policy: SessionPolicy
    due: int | None
    windows: list[Window]
    score: int
    mutable: bool
    before: list[Key] = field(default_factory=list)
    kept: list[Span] = field(default_factory=list)
    old: list[Block] = field(default_factory=list)
    blocked: bool = False
    early: bool = False

    @property
    def need(self) -> int:
        return max(0, self.remaining - sum(z - a for a, z in self.kept))


@dataclass
class Day:
    date: date
    start: int
    end: int
    free: list[Span]
    preferred: list[tuple[int, int, int]]
    budget: int


class Problem:
    def __init__(self, request: PlanRequest):
        self.request = request
        s = request.snapshot
        self.s = s
        p = s.preferences
        if s.revision != request.baseRevision:
            raise stale()
        self.zone = zone(p.timezone)
        self.start = upper(s.now)
        self.end = lower(s.horizonEnd)
        self.gap = p.breakMinutes
        self.buffer = p.bufferMinutes or 0
        self._check_limits()
        items = {item.id: item for item in s.items}
        steps = {step.id: step for step in s.steps}
        self.allowed = set(request.affectedItemIds)
        self.blocks = {block.id: block for block in s.blocks}
        order = self._check_relationships(items, steps)
        self._init_calendar()
        self._classify_blocks(items, steps)
        self._reserve_time()
        self._build_units(items, steps, order)
        self._attach_blocks()

    def _check_limits(self) -> None:
        s = self.s
        p = s.preferences
        check(
            0 < (s.horizonEnd - s.now).total_seconds() <= MAX_HORIZON * 86400 and self.start < self.end,
            "规划范围必须为未来 1 分钟至 30 天。",
        )
        check(2000 <= s.now.year <= 2200, "规划日期超出支持范围。")
        check(
            p.minSessionMinutes <= p.preferredSessionMinutes <= (p.maxSessionMinutes or 1440) <= 1440
            and p.breakMinutes <= 1440
            and p.maxDailyTaskMinutes <= 1440,
            "请检查会话时长和每日上限。",
        )
        if (
            len(s.items) > 1000
            or len(s.steps) > 1500
            or len(s.blocks) > 5000
            or len(s.courseRules) > 500
            or len(s.dependencies) > 5000
            or len(p.rules) > 1200
        ):
            raise Failure(413, "TOO_MANY_OBJECTS", "请缩小本次规划的范围。")
        for rows in [s.items, s.steps, s.blocks, s.semesters, s.courseRules, s.courseExceptions]:
            check(len({v.id for v in rows}) == len(rows), "对象标识重复。")

    def _check_relationships(self, items: dict[str, Item], steps: dict[str, Step]) -> list[str]:
        s = self.s
        check(self.allowed.issubset(items), "可调整列表包含未知事项。")
        for i in s.items:
            check(
                i.title.strip()
                and (
                    i.relatedCourseId is None
                    or (i.relatedCourseId in items and items[i.relatedCourseId].kind == "COURSE")
                ),
                "事项名称为空或关联课程不存在。",
            )
            check(i.kind != "COURSE" or i.status not in ("COMPLETED", "ARCHIVED"), "课程不应标记完成。")
        for x in s.steps:
            check(
                x.itemId in items and items[x.itemId].kind in ("FLEXIBLE", "PROJECT"),
                "步骤所属任务无效。",
            )
        for e in s.dependencies:
            check(
                e.predecessorId in steps
                and e.successorId in steps
                and steps[e.predecessorId].status != "CANCELLED"
                and steps[e.successorId].status != "CANCELLED"
                and steps[e.predecessorId].itemId == steps[e.successorId].itemId,
                "依赖两端应属于同一任务。",
            )
        return topology(steps, ((e.predecessorId, e.successorId) for e in s.dependencies))

    def _check_projection(self, block: Block, item: Item, canonical: dict[str, Block]) -> None:
        if block.source == "COURSE":
            check(item.kind == "COURSE" and block.mobility == "IMMUTABLE", "课程投影不允许移动。")
            if lower(block.startAt) < self.end + self.buffer:
                real = canonical.get(block.id)
                check(
                    real
                    and real.itemId == block.itemId
                    and real.startAt == block.startAt
                    and real.endAt == block.endAt,
                    "课表投影已失效。",
                )
        elif block.id in canonical:
            raise Failure(422, "DUPLICATE_ID", "时间块与课程实例标识重复。")

    def _classify_blocks(self, items: dict[str, Item], steps: dict[str, Step]) -> None:
        s = self.s
        derived = course_blocks(s, self.start - self.buffer, self.end + self.buffer)
        canonical = {block.id: block for block in derived}
        immutable = [
            (lower(block.startAt) - self.buffer, upper(block.endAt) + self.buffer) for block in derived
        ]
        preserved: list[Block] = []
        changes: list[Block] = []
        for block in s.blocks:
            item = items.get(block.itemId)
            check(item and block.startAt < block.endAt, "时间块为空或缺少关联对象。")
            check(
                not block.stepId or block.stepId in steps and steps[block.stepId].itemId == item.id,
                "时段所属步骤无效。",
            )
            if block.status not in ("ACTIVE", "BLOCKED"):
                continue
            if block.endAt <= s.now and not (
                block.mobility == "IMMUTABLE" and upper(block.endAt) + self.buffer > self.start
            ):
                continue
            check(item.status in LIVE, "非活跃事项仍有执行时段。")
            self._check_projection(block, item, canonical)
            if item.kind in ("FIXED", "COURSE"):
                check(
                    block.mobility == "IMMUTABLE"
                    and block.stepId is None
                    and block.status == "ACTIVE"
                    and (item.kind == "COURSE") == (block.source == "COURSE"),
                    "课程和已确定的安排应保持原位。",
                )
                immutable.append((lower(block.startAt) - self.buffer, upper(block.endAt) + self.buffer))
                continue
            check(
                block.mobility != "IMMUTABLE"
                and (block.status != "BLOCKED" or block.mobility == "LOCKED"),
                "不可调整时段状态错误。",
            )
            if block.mobility == "LOCKED" and _past_deadline(block, item, steps.get(block.stepId)):
                block = block.model_copy(update={"status": "BLOCKED"})
            if self.can_move(block):
                changes.append(block)
            else:
                preserved.append(block)
        self.immutable = merge(immutable)
        self.reserved = preserved
        self.candidates = changes
        self.ids = set(self.blocks) | set(canonical)

    def _reserve_time(self) -> None:
        preserved = self.reserved
        self.busy = [
            (lower(block.startAt) - self.gap, upper(block.endAt) + self.gap) for block in preserved
        ]
        self.busy = merge(self.busy)
        for d in self.days:
            d.free = subtract(d.free, self.immutable)
            for block in preserved:
                if block.status != "ACTIVE":
                    continue
                amount = max(
                    0, min(d.end, upper(block.endAt)) - max(d.start, self.start, lower(block.startAt))
                )
                d.budget = max(0, d.budget - amount)

    def _build_units(self, items: dict[str, Item], steps: dict[str, Step], topo: list[str]) -> None:
        s = self.s
        self.units: dict[Key, Unit] = {}
        parents = {x.itemId for x in s.steps if x.status != "CANCELLED"}
        candidates = [
            (item, None)
            for item in s.items
            if item.id not in parents and item.kind in ("FLEXIBLE", "PROJECT")
        ]
        candidates.extend((items[steps[k].itemId], steps[k]) for k in topo if steps[k].status in LIVE)
        follows = defaultdict(set)
        direct = defaultdict(list)
        for e in s.dependencies:
            if steps[e.successorId].status in LIVE:
                follows[e.predecessorId].add(e.successorId)
                if steps[e.predecessorId].status != "COMPLETED":
                    direct[e.successorId].append(e.predecessorId)
        for k in reversed(topo):
            for child in list(follows[k]):
                if len(follows[k]) >= 5:
                    break
                follows[k].update(follows[child])
        for item, step in candidates:
            if item.status not in LIVE or item.pendingTime:
                continue
            unit = self._make_unit(item, step, len(follows[step.id]) if step else 0)
            if step:
                unit.before = [(item.id, pred) for pred in direct[step.id]]
            self.units[unit.key] = unit

    def _make_unit(self, item: Item, step: Step | None, successors: int) -> Unit:
        value = step or item
        key = (item.id, step.id if step else None)
        policy = value.sessionPolicy
        check(
            policy.minMinutes <= policy.preferredMinutes <= policy.maxMinutes <= 1440,
            "任务的会话时长顺序无效。",
        )
        check((value.remainingMinutes or 0) <= 525600, "单项工作量超出范围。")
        due = min((lower(x.deadlineAt) for x in (item, value) if x.deadlineAt), default=None)
        windows = self._windows([item, step] if step else [item], due)
        remaining = (
            value.remainingMinutes if value.remainingMinutes is not None else value.estimatedMinutes or 0
        )
        free = sum(z - a for a, z, _ in windows)
        score = priority(
            (due - self.start) / 60 if due is not None else None,
            item.importance if item.importance is not None else item.priority,
            remaining,
            free,
            successors,
            user=item.priority if item.prioritySource == "USER" else None,
        )
        return Unit(
            key, remaining, policy, due, windows, score, not self.allowed or item.id in self.allowed
        )

    def _windows(self, owners: list[Item | Step], due: int | None) -> list[Window]:
        early = max([self.start] + [upper(x.earliestStartAt) for x in owners if x.earliestStartAt])
        filters = []
        for w in owners:
            if w.executionWindows:
                check(
                    len(w.executionWindows) <= 180
                    and all(unit.startAt < unit.endAt for unit in w.executionWindows),
                    "个别可执行窗口无效。",
                )
                filters.append(
                    [
                        (upper(unit.startAt), lower(unit.endAt))
                        for unit in w.executionWindows
                        if upper(unit.startAt) < lower(unit.endAt)
                    ]
                )
        windows = []
        limit = min(self.end, due if due is not None else self.end)
        if early < limit:
            for j, d in enumerate(self.days):
                free = intersect(d.free, [(early, limit)])
                for mask in filters:
                    free = intersect(free, mask)
                windows.extend((a, z, j) for a, z in subtract(free, self.busy))
        return windows

    def _attach_blocks(self) -> None:
        change_ids = {block.id for block in self.candidates}
        for block in self.reserved + self.candidates:
            unit = self.units.get((block.itemId, block.stepId))
            check(unit, "已完成的步骤或带步骤的父任务不能排程。")
            if block.id in change_ids:
                unit.old.append(block)
            elif block.status == "BLOCKED":
                unit.blocked = True
            else:
                # A running session still covers the planned work. Only its future
                # portion consumes daily budget; elapsed time is not actual progress.
                interval = upper(block.startAt), lower(block.endAt)
                if interval[0] < interval[1]:
                    unit.kept.append(interval)
        for unit in self.units.values():
            unit.old.sort(key=lambda block: (block.startAt, block.id))
            unit.kept.sort()

    def can_move(self, block: Block) -> bool:
        return (
            block.mobility == "MOVABLE"
            and block.status == "ACTIVE"
            and block.startAt > self.s.now
            and block.endAt <= self.s.horizonEnd
            and (not self.allowed or block.itemId in self.allowed)
        )

    def _init_calendar(self):
        p = self.s.preferences
        for r in p.rules:
            check(
                (r.localDate is None) != (r.weekday is None) and r.startMinute < r.endMinute,
                "作息规则必须有唯一日期或星期，起止时间应有序。",
            )
        usage = {v.localDate: v.minutes for v in self.s.dailyUsage or []}
        check(len(usage) == len(self.s.dailyUsage or []), "实际工作量的日期重复。")
        self.days: list[Day] = []
        day = exact(self.start, self.zone).date()
        while day <= exact(self.end - 1, self.zone).date():
            a = local(day, 0, self.zone)
            b = local(day, 1440, self.zone)
            rules = [r for r in p.rules if r.localDate == day or r.weekday == day.isoweekday()]
            weekly_available = []
            weekly_forbidden = []
            date_available = []
            date_forbidden = []
            preferred = []
            for r in rules:
                left = local(day, r.startMinute, self.zone)
                right = local(day, r.endMinute, self.zone)
                if r.kind == "AVAILABLE":
                    (date_available if r.localDate == day else weekly_available).append((left, right))
                elif r.kind == "PROTECTED":
                    (date_forbidden if r.localDate == day else weekly_forbidden).append((left, right))
                else:
                    preferred.append((left, right, r.weight))
            day_free = subtract(
                merge(subtract(weekly_available, weekly_forbidden) + date_available),
                date_forbidden,
            )
            free = intersect(day_free, [(self.start, self.end)])
            self.days.append(
                Day(day, a, b, free, preferred, max(0, p.maxDailyTaskMinutes - usage.get(day, 0)))
            )
            day += timedelta(days=1)
