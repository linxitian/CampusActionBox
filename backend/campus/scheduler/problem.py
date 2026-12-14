"""Build the immutable calendar, retained workload and schedulable units for one revision."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import TypeAlias

from ..boundary import stale, Failure
from ..config import MAX_HORIZON
from ..dto import Block, PlanRequest, SessionPolicy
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
        items = {item.id: item for item in s.items}
        steps = {step.id: step for step in s.steps}
        self.allowed = set(request.affectedItemIds)
        check(self.allowed.issubset(items), "可调整列表包含未知事项。")
        self.blocks = {b.id: b for b in s.blocks}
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
        topo = topology(steps, ((e.predecessorId, e.successorId) for e in s.dependencies))
        self._init_calendar()
        derived = course_blocks(s, self.start - self.buffer, self.end + self.buffer)
        canonical = {b.id: b for b in derived}
        immutable = [(lower(b.startAt) - self.buffer, upper(b.endAt) + self.buffer) for b in derived]
        preserved: list[Block] = []
        changes: list[Block] = []
        blocked: set[Key] = set()
        for b in s.blocks:
            i = items.get(b.itemId)
            check(i and b.startAt < b.endAt, "时间块为空或缺少关联对象。")
            check(
                not b.stepId or b.stepId in steps and steps[b.stepId].itemId == i.id, "时段所属步骤无效。"
            )
            if b.status not in ("ACTIVE", "BLOCKED"):
                continue
            if b.endAt <= s.now and not (
                b.mobility == "IMMUTABLE" and upper(b.endAt) + self.buffer > self.start
            ):
                continue
            check(i.status in LIVE, "非活跃事项仍有执行时段。")
            if b.source == "COURSE":
                check(i.kind == "COURSE" and b.mobility == "IMMUTABLE", "课程投影不允许移动。")
                if lower(b.startAt) < self.end + self.buffer:
                    real = canonical.get(b.id)
                    check(
                        real
                        and real.itemId == b.itemId
                        and real.startAt == b.startAt
                        and real.endAt == b.endAt,
                        "课表投影已失效。",
                    )
            elif b.id in canonical:
                raise Failure(422, "DUPLICATE_ID", "时间块与课程实例标识重复。")
            if i.kind in ("FIXED", "COURSE"):
                check(
                    b.mobility == "IMMUTABLE"
                    and b.stepId is None
                    and b.status == "ACTIVE"
                    and (i.kind == "COURSE") == (b.source == "COURSE"),
                    "课程和已确定的安排应保持原位。",
                )
                immutable.append((lower(b.startAt) - self.buffer, upper(b.endAt) + self.buffer))
                continue
            check(
                b.mobility != "IMMUTABLE" and (b.status != "BLOCKED" or b.mobility == "LOCKED"),
                "不可调整时段状态错误。",
            )
            if b.status == "BLOCKED":
                blocked.add((b.itemId, b.stepId))
            if self.can_move(b):
                changes.append(b)
            else:
                preserved.append(b)
        self.immutable = merge(immutable)
        self.reserved = preserved
        self.candidates = changes
        self.busy = [(lower(b.startAt) - self.gap, upper(b.endAt) + self.gap) for b in preserved]
        self.busy = merge(self.busy)
        for d in self.days:
            d.free = subtract(d.free, self.immutable)
            for b in preserved:
                if b.status != "ACTIVE":
                    continue
                amount = max(0, min(d.end, upper(b.endAt)) - max(d.start, self.start, lower(b.startAt)))
                d.budget = max(0, d.budget - amount)
        self.units: dict[Key, Unit] = {}
        parents = {x.itemId for x in s.steps if x.status != "CANCELLED"}
        candidates = [
            (i, None) for i in s.items if i.id not in parents and i.kind in ("FLEXIBLE", "PROJECT")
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
        for i, step in candidates:
            if i.status not in LIVE or i.pendingTime:
                continue
            value = step or i
            key = (i.id, step.id if step else None)
            pol = value.sessionPolicy
            check(
                pol.minMinutes <= pol.preferredMinutes <= pol.maxMinutes <= 1440,
                "任务的会话时长顺序无效。",
            )
            check((value.remainingMinutes or 0) <= 525600, "单项工作量超出范围。")
            due = min((lower(x.deadlineAt) for x in (i, value) if x.deadlineAt), default=None)
            early = max(
                [self.start] + [upper(x.earliestStartAt) for x in (i, value) if x.earliestStartAt]
            )
            filters = []
            for w in [i, value] if step else [i]:
                if w.executionWindows:
                    check(
                        len(w.executionWindows) <= 180
                        and all(u.startAt < u.endAt for u in w.executionWindows),
                        "个别可执行窗口无效。",
                    )
                    filters.append(
                        [
                            (upper(u.startAt), lower(u.endAt))
                            for u in w.executionWindows
                            if upper(u.startAt) < lower(u.endAt)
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
            remaining = (
                value.remainingMinutes
                if value.remainingMinutes is not None
                else value.estimatedMinutes or 0
            )
            free = sum(z - a for a, z, _ in windows)
            score = priority(
                (due - self.start) / 60 if due is not None else None,
                i.importance if i.importance is not None else i.priority,
                remaining,
                free,
                len(follows[step.id]) if step else 0,
                user=i.priority if i.prioritySource == "USER" else None,
            )
            unit = Unit(
                key, remaining, pol, due, windows, score, not self.allowed or i.id in self.allowed
            )
            unit.blocked = key in blocked
            if step:
                unit.before = [(i.id, pred) for pred in direct[step.id]]
            self.units[key] = unit
        change_ids = {b.id for b in changes}
        for b in preserved + changes:
            u = self.units.get((b.itemId, b.stepId))
            check(u, "已完成的步骤或带步骤的父任务不能排程。")
            if b.id in change_ids:
                u.old.append(b)
            elif b.status != "BLOCKED":
                # A running session still covers the planned work. Only its future
                # portion consumes daily budget; elapsed time is not actual progress.
                interval = upper(b.startAt), lower(b.endAt)
                if interval[0] < interval[1]:
                    u.kept.append(interval)
        for u in self.units.values():
            u.old.sort(key=lambda b: (b.startAt, b.id))
            u.kept.sort()
        self.ids = set(self.blocks) | set(canonical)

    def can_move(self, b: Block) -> bool:
        return (
            b.mobility == "MOVABLE"
            and b.status == "ACTIVE"
            and b.startAt > self.s.now
            and b.endAt <= self.s.horizonEnd
            and (not self.allowed or b.itemId in self.allowed)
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
