"""Build and refine a proposal using whitelisted fields. Only the client owns mutations."""

from __future__ import annotations

from datetime import datetime, timedelta
import re

from ..dto import (
    AvailabilityRule,
    Draft,
    Interval,
    Snapshot,
    Item,
    Block,
    CourseRule,
    PendingCourse,
    PendingTime,
    Dependency,
    CourseException,
    CourseChangeHint,
    DeleteDraftObject,
    UpsertItem,
    UpsertStep,
    UpsertBlock,
    UpsertCourseRule,
    UpsertCourseException,
    PlanRequest,
    SessionPolicy,
    Step,
)
from ..boundary import stale
from ..scheduler.timebox import check, exact, local, merge, subtract, zone
from ..scheduler.ordering import topology
from .semantics import (
    uid,
    issue,
    session,
    preferences,
    scoped_preferences,
    duration,
    breakdown,
    allocate,
    normalized,
    normalize_time,
    closest,
    unique_target,
)
from .shapes import Findings, Finding, Edit, Refinement, StepEdit
from .steps import apply_step_edits
from .partial import (
    activate_pending,
    allow_partial,
    facts,
    minute,
    normalize_edit_time,
    pending_window,
    resolve_time,
)
from .academic import (
    Session,
    as_term,
    bindable,
    overlay_calendar,
    bind_existing,
    patch_calendar,
    reconcile_courses,
    sessions,
    term_for,
    weeks,
)

UPSERTS = {
    "ITEM": UpsertItem,
    "STEP": UpsertStep,
    "BLOCK": UpsertBlock,
    "COURSE_RULE": UpsertCourseRule,
    "COURSE_EXCEPTION": UpsertCourseException,
}
GROUP = {
    "ITEM": "items",
    "STEP": "steps",
    "BLOCK": "blocks",
    "COURSE_RULE": "courseRules",
    "COURSE_EXCEPTION": "courseExceptions",
}


def upsert(d: Draft, name: str, value, previous=None):
    cls = UPSERTS[name]
    for op in d.operations:
        if isinstance(op, cls) and op.value.id == value.id:
            check(previous and op.expectedRevision == previous.revision, "同一对象的更新版本不一致。")
            op.value = value
            return
    d.operations.append(
        cls(op="UPSERT_" + name, value=value, expectedRevision=previous.revision if previous else None)
    )


def values(d: Draft, name: str):
    return [o.value for o in d.operations if o.op == "UPSERT_" + name]


def target(op):
    if isinstance(op, DeleteDraftObject):
        return op.targetId
    return getattr(op.value, "itemId", op.value.id)


def remove(d: Draft, id: str, snapshot: Snapshot):
    children = {s.id for s in values(d, "STEP") + snapshot.steps if s.itemId == id}
    rules = {r.id for r in values(d, "COURSE_RULE") if r.itemId == id}
    d.operations = [
        o
        for o in d.operations
        if target(o) != id
        and not (isinstance(o, UpsertCourseException) and o.value.ruleId in rules)
        and not (isinstance(o, DeleteDraftObject) and o.targetType == "STEP" and o.targetId in children)
    ]
    d.dependencies = [
        edge for edge in d.dependencies if not {edge.predecessorId, edge.successorId} & children
    ]
    d.dependencyReplaceItemIds = [x for x in d.dependencyReplaceItemIds if x != id]
    d.ambiguities = [a for a in d.ambiguities if a.targetId not in children | rules | {id}]
    for item in values(d, "ITEM"):
        if item.relatedCourseId == id:
            item.relatedCourseId = None


def set_steps(d: Draft, item: Item, parts, s: Snapshot, override: int | None = None):
    saved = [
        o
        for o in d.operations
        if isinstance(o, UpsertStep) and o.value.itemId == item.id and o.expectedRevision is not None
    ]
    if saved:
        check(
            all(
                o.value.status == "PENDING" and o.value.remainingMinutes == o.value.estimatedMinutes
                for o in saved
            )
            and not any(
                b.itemId == item.id
                and b.status in ("ACTIVE", "BLOCKED")
                and b.endAt > s.now
                and (b.mobility != "MOVABLE" or b.startAt < s.now)
                for b in s.blocks
            ),
            "部分步骤已完成、执行中或已锁定，请只调整未完成的步骤。",
        )
        d.operations.extend(
            DeleteDraftObject(
                op="DELETE_OBJECT",
                targetType="STEP",
                targetId=o.value.id,
                expectedRevision=o.expectedRevision,
            )
            for o in saved
        )
    old = {x.id for x in values(d, "STEP") if x.itemId == item.id}
    d.operations = [o for o in d.operations if not isinstance(o, UpsertStep) or o.value.id not in old]
    d.dependencies = [
        e for e in d.dependencies if e.predecessorId not in old and e.successorId not in old
    ]
    steps, edges = breakdown(item, parts, s.preferences)
    if steps and override:
        allocate(steps, override)
    for step in steps:
        upsert(d, "STEP", step)
    d.dependencies.extend(edges)
    if item.id not in d.dependencyReplaceItemIds:
        d.dependencyReplaceItemIds.append(item.id)
    if steps:
        item.estimatedMinutes = item.remainingMinutes = sum(x.estimatedMinutes for x in steps)


def _same_rule(rule: CourseRule, day: int, first: int, last: int, week_days: list[int]) -> bool:
    return (
        rule.weekday == day
        and rule.startPeriod == first
        and rule.endPeriod == last
        and sorted(set(rule.weeks)) == week_days
    )


def _match_course_rule(s: Snapshot, course_id: str, day) -> CourseRule | None:
    if not day:
        return None
    possible = []
    for rule in s.courseRules:
        if rule.itemId != course_id or rule.weekday != day.isoweekday():
            continue
        term = next((t for t in s.semesters if t.id == rule.semesterId), None)
        if term and ((day - term.week1Monday).days // 7 + 1) in rule.weeks:
            possible.append(rule)
    return possible[0] if len(possible) == 1 else None


def course(
    d: Draft,
    item: Item,
    f: Finding,
    s: Snapshot,
    existing: Item | None,
    allow_append: bool = False,
):
    term = term_for(s)
    previous = [r for r in s.courseRules if r.itemId == item.id]
    old = None if allow_append else previous[0] if len(previous) == 1 else None
    if old:
        old = next((r for r in values(d, "COURSE_RULE") if r.id == old.id), old)
    if existing and not old:
        d.ambiguities.append(issue(item.id, "weekday", "请选择需要更新的具体上课位置。"))
        return
    week_days = weeks(f.weeks, f.parity, term.weekCount if term else 0)
    if old and not week_days:
        week_days = old.weeks
    day = f.weekday or (old.weekday if old else None)
    first = f.startPeriod or (old.startPeriod if old else None)
    last = f.endPeriod or (old.endPeriod if old else first)
    if first and last and first > last:
        first = last = None
    if (
        not (day and first and last and week_days)
        or not term
        or (
            max(week_days) > term.weekCount
            or not {first, last}.issubset({p.periodNo for p in term.periods})
        )
    ):
        if old:
            d.ambiguities.append(issue(item.id, "courseRule", "请核对原课程所在学期和节次。"))
            return
        row = PendingCourse(
            id=uid(),
            semesterId=term.id if term else None,
            weekday=day,
            startPeriod=first,
            endPeriod=last,
            weeks=week_days,
            parity=f.parity,
            teacher=f.teacher,
            location=f.location,
        )
        if not any(
            v.model_dump(exclude={"id"}) == row.model_dump(exclude={"id"})
            for v in item.pendingCourses or []
        ):
            item.pendingCourses = [*(item.pendingCourses or []), row]
        return
    if any(
        r.itemId == item.id and _same_rule(r, day, first, last, week_days)
        for r in values(d, "COURSE_RULE")
    ):
        d.notices.append("同一份导入已合并重复课次：" + item.title)
        return
    rule = CourseRule(
        id=old.id if old else uid(),
        itemId=item.id,
        semesterId=term.id if term else "unbound",
        weekday=day,
        startPeriod=first,
        endPeriod=last,
        weeks=week_days,
        location=f.location if f.location is not None else old.location if old else None,
        teacher=f.teacher if f.teacher is not None else old.teacher if old else None,
        revision=old.revision if old else 1,
    )
    upsert(d, "COURSE_RULE", rule, old)


def changed_course(d: Draft, f: Finding, s: Snapshot, old: Item):
    day = f.originalLocalDate
    rule = _match_course_rule(s, old.id, day)
    move = f.intent == "MOVE_CLASS"
    if not rule or (move and not (f.startAt and f.endAt and f.startAt < f.endAt and f.endAt > s.now)):
        what = "核对原课次和调整后的起止时间" if move else "核对需要停课的日期与节次"
        q = issue(old.id, "courseException", f"「{old.title}」请{what}。")
        q.courseChange = CourseChangeHint(
            action="MOVE" if move else "CANCEL",
            originalLocalDate=day,
            startAt=f.startAt,
            endAt=f.endAt,
            location=f.location,
        )
        d.ambiguities.append(q)
        return
    previous = next(
        (v for v in s.courseExceptions if v.ruleId == rule.id and v.originalLocalDate == day), None
    )
    exception = CourseException(
        id=previous.id if previous else uid(),
        ruleId=rule.id,
        originalLocalDate=day,
        action="MOVE" if move else "CANCEL",
        startAt=f.startAt if move else None,
        endAt=f.endAt if move else None,
        location=f.location,
        revision=previous.revision if previous else 1,
    )
    if any(e.ruleId == rule.id and e.originalLocalDate == day for e in values(d, "COURSE_EXCEPTION")):
        d.notices.append("同一课次有多条变更，请核对「" + old.title + "」的最终时间。")
        return
    upsert(d, "COURSE_EXCEPTION", exception, previous)


def fixed(d: Draft, i: Item, f: Finding, s: Snapshot):
    previous = next(
        (b for b in s.blocks if b.itemId == i.id and b.status == "ACTIVE" and b.mobility == "IMMUTABLE"),
        None,
    )
    if previous:
        previous = next((b for b in values(d, "BLOCK") if b.id == previous.id), previous)
        if f.startAt and not f.endAt:
            f.endAt = f.startAt + (previous.endAt - previous.startAt)
            d.notices.append(i.title + " 沿用原时长，请核对。")
        f.startAt = f.startAt or previous.startAt
        f.endAt = f.endAt or previous.endAt
    if not f.startAt or not f.endAt or f.startAt >= f.endAt:
        if not f.startAt:
            d.ambiguities.append(issue(i.id, "startAt", "请补充准确的开始时间。"))
        d.ambiguities.append(
            issue(
                i.id,
                "endAt",
                "请补充有效的结束时间。",
                True,
                f.startAt.isoformat() if f.startAt else None,
            )
        )
        return
    if f.endAt <= s.now:
        d.ambiguities.append(issue(i.id, "startAt", "此通知的安排已结束，请核对原始日期。"))
    block = Block(
        id=previous.id if previous else uid(),
        itemId=i.id,
        stepId=None,
        startAt=f.startAt,
        endAt=f.endAt,
        mobility="IMMUTABLE",
        source=previous.source if previous else "AI",
        status="ACTIVE",
        revision=previous.revision if previous else 1,
    )
    upsert(d, "BLOCK", block, previous)


def set_minutes(target: Item | Step, minutes: int, parts: list[Step] | None = None):
    if parts:
        done = sum(x.estimatedMinutes for x in parts if x.status == "COMPLETED")
        allocate([x for x in parts if x.status in ("PENDING", "IN_PROGRESS")], minutes - done)
        target.estimatedMinutes = minutes
        target.remainingMinutes = sum(
            x.remainingMinutes for x in parts if x.status in ("PENDING", "IN_PROGRESS")
        )
    else:
        spent = max(
            0,
            (target.estimatedMinutes or 0)
            - (
                target.remainingMinutes
                if target.remainingMinutes is not None
                else target.estimatedMinutes or 0
            ),
        )
        check(minutes > spent, "预计总时长需要大于已有进度。")
        target.estimatedMinutes = minutes
        target.remainingMinutes = minutes - spent


def _merge_intervals(intervals: list[Interval]) -> list[Interval]:
    if len(intervals) <= 1:
        return list(intervals)
    ordered = sorted(intervals, key=lambda w: (w.startAt, w.endAt))
    out: list[Interval] = [ordered[0]]
    for w in ordered[1:]:
        if w.startAt <= out[-1].endAt:
            if w.endAt > out[-1].endAt:
                out[-1] = Interval(startAt=out[-1].startAt, endAt=w.endAt)
        else:
            out.append(w)
    return out


def _day_free_minutes(pref, day) -> list[tuple[int, int]]:
    rules = [r for r in pref.rules if r.localDate == day or r.weekday == day.isoweekday()]
    w_avail = [(r.startMinute, r.endMinute) for r in rules if r.localDate is None and r.kind == "AVAILABLE"]
    w_prot = [(r.startMinute, r.endMinute) for r in rules if r.localDate is None and r.kind == "PROTECTED"]
    d_avail = [(r.startMinute, r.endMinute) for r in rules if r.localDate == day and r.kind == "AVAILABLE"]
    d_prot = [(r.startMinute, r.endMinute) for r in rules if r.localDate == day and r.kind == "PROTECTED"]
    return subtract(merge(subtract(w_avail, w_prot) + d_avail), d_prot)


def _unlock_explicit_windows(d: Draft, s: Snapshot, windows: list[Interval]) -> None:
    """Honor explicit user-commanded clock ranges that extend beyond default availability or weekly breaks."""
    if not windows:
        return
    tz = zone(s.preferences.timezone)
    pref = (d.temporaryPreferences or s.preferences).model_copy(deep=True)
    changed = False
    for w in windows:
        if w.endAt <= w.startAt or (w.endAt - w.startAt) > timedelta(days=1):
            continue
        a = w.startAt.astimezone(tz)
        z = w.endAt.astimezone(tz)
        start_min = a.hour * 60 + a.minute
        end_min = z.hour * 60 + z.minute
        next_midnight = z.date() == a.date() + timedelta(days=1) and end_min == 0
        same_day_end = z.date() == a.date() and end_min >= 1439
        if start_min == 0 and (next_midnight or same_day_end):
            # Date-only full-day constraint still respects user's normal sleep/meal schedule.
            continue
        # "From HH:MM onward" (ends at midnight) unlocks only when HH:MM itself is outside current free time.
        if next_midnight:
            day_free = _day_free_minutes(pref, a.date())
            if any(left <= start_min < right for left, right in day_free):
                continue
        slices: list[tuple] = []
        if z.date() == a.date():
            slices.append((a.date(), start_min, min(1440, end_min + (1 if z.second > 0 and end_min < 1440 else 0))))
        else:
            if start_min < 1440:
                slices.append((a.date(), start_min, 1440))
            if end_min > 0:
                slices.append((z.date(), 0, min(1440, end_min)))
        for day, left, right in slices:
            if left >= right:
                continue
            missing = subtract([(left, right)], _day_free_minutes(pref, day))
            if not missing:
                continue
            existing = [
                (r.startMinute, r.endMinute)
                for r in pref.rules
                if r.localDate == day and r.kind == "AVAILABLE"
            ]
            merged_ranges = merge(existing + missing)
            pref.rules = [
                r for r in pref.rules if not (r.localDate == day and r.kind == "AVAILABLE")
            ] + [
                AvailabilityRule(
                    weekday=None,
                    localDate=day,
                    startMinute=lo,
                    endMinute=hi,
                    kind="AVAILABLE",
                    weight=100,
                    reason="本次延长时段",
                )
                for lo, hi in merged_ranges
            ]
            # If a previous temporary single-date PROTECTED rule blocked this explicitly requested slice, trim it.
            next_rules: list[AvailabilityRule] = []
            for r in pref.rules:
                if r.localDate == day and r.kind == "PROTECTED":
                    for lo, hi in subtract([(r.startMinute, r.endMinute)], missing):
                        next_rules.append(r.model_copy(update={"startMinute": lo, "endMinute": hi}))
                else:
                    next_rules.append(r)
            pref.rules = next_rules
            changed = True
    if changed:
        d.temporaryPreferences = pref if pref != s.preferences else None


def _sync_temp_available_to_windows(
    d: Draft, s: Snapshot, added_rules: list[AvailabilityRule], edited_window_ids: set[str]
) -> None:
    """When temporary single-date AVAILABLE rules are added, expand matching item windows on that date."""
    dated = [r for r in added_rules if r.localDate is not None and r.kind == "AVAILABLE"]
    if not dated:
        return
    tz = zone(s.preferences.timezone)
    for item in values(d, "ITEM"):
        if item.kind not in ("FLEXIBLE", "PROJECT") or not item.executionWindows or item.id in edited_window_ids:
            continue
        extra: list[Interval] = []
        item_days = {
            d0
            for w in item.executionWindows
            for d0 in (w.startAt.astimezone(tz).date(), (w.endAt - timedelta(seconds=1)).astimezone(tz).date())
        }
        for r in dated:
            if r.localDate in item_days:
                extra.append(
                    Interval(
                        startAt=exact(local(r.localDate, r.startMinute, tz), tz),
                        endAt=exact(
                            local(
                                r.localDate + timedelta(days=1) if r.endMinute == 1440 else r.localDate,
                                0 if r.endMinute == 1440 else r.endMinute,
                                tz,
                            ),
                            tz,
                        ),
                    )
                )
        if extra:
            item.executionWindows = _merge_intervals(list(item.executionWindows) + extra)


def create_draft(found: Findings, s: Snapshot, reference: datetime | None, images: bool) -> Draft:
    d = Draft(
        id=uid(),
        baseRevision=s.revision,
        draftRevision=1,
        operations=[],
        dependencies=[],
        dependencyReplaceItemIds=[],
        ambiguities=[],
        plan=None,
        summary="",
        notices=found.ignored.copy(),
        autoEstimateItemIds=[],
    )
    seen = set()
    for data in found.items:
        f = data.model_copy(deep=True)
        f.title = f.title.strip()
        if not f.title or not f.evidence.strip():
            continue
        if f.intent in ("MOVE_CLASS", "CANCEL_CLASS"):
            f.kind = "COURSE"
        notes = normalize_time(f, s, reference, images)
        if f.kind == "COURSE":
            term = term_for(s)
            if f.parity and (term or f.weeks):
                f.weeks = weeks(f.weeks, f.parity, term.weekCount if term else 0)
            if f.startPeriod and not f.endPeriod and f.intent == "NEW":
                f.endPeriod = f.startPeriod
        signature = (
            f.model_dump_json(exclude_defaults=True, exclude={"evidence"})
            if f.kind == "COURSE"
            else f.model_dump_json(exclude_defaults=True)
        )
        if signature in seen:
            d.notices.append("同一条通知已忽略重复识别：" + f.title)
            continue
        seen.add(signature)
        existing = unique_target(f, s) if f.intent != "NEW" else None
        if f.intent != "NEW" and not existing:
            d.ambiguities.append(
                issue(None, "originalTitle", "无法唯一定位「" + f.title + "」，已跳过变更。", False)
            )
            continue
        if f.intent == "CANCEL":
            if not re.search("取消|撤销|作废|不用|不再|不交|无需|撤回", f.evidence):
                d.notices.append("未找到明确取消依据，保留「" + f.title + "」。")
                continue
            remove(d, existing.id, s)
            existing_rules = {r.id for r in s.courseRules if r.itemId == existing.id}
            d.operations = [
                o
                for o in d.operations
                if not isinstance(o, UpsertCourseException) or o.value.ruleId not in existing_rules
            ]
            d.operations.append(
                DeleteDraftObject(
                    op="DELETE_OBJECT",
                    targetType="ITEM",
                    targetId=existing.id,
                    expectedRevision=existing.revision,
                )
            )
            continue
        if existing and any(
            isinstance(o, DeleteDraftObject) and o.targetType == "ITEM" and o.targetId == existing.id
            for o in d.operations
        ):
            d.notices.append("「" + existing.title + "」已有取消请求，请核对后再调整。")
            continue
        if f.intent in ("MOVE_CLASS", "CANCEL_CLASS"):
            if f.intent == "CANCEL_CLASS" and not re.search(
                "停课|不上|取消|停上|暂停|停一次|无需上课|不用上课", f.evidence
            ):
                d.notices.append("未找到明确停课依据，保留「" + f.title + "」。")
                continue
            changed_course(d, f, s, existing)
            continue
        near, score = closest(f, s)
        if (
            f.kind == "COURSE"
            and f.intent == "NEW"
            and near
            and normalized(near.title) == normalized(f.title)
            and term
            and any(
                r.itemId == near.id
                and r.semesterId == term.id
                and _same_rule(r, f.weekday, f.startPeriod, f.endPeriod, f.weeks or [])
                and (not f.location or r.location == f.location)
                and (not f.teacher or r.teacher == f.teacher)
                for r in s.courseRules
            )
        ):
            d.notices.append("已保留课表中相同的课次：" + near.title)
            continue
        reused_draft_course = (
            next(
                (
                    x
                    for x in values(d, "ITEM")
                    if x.kind == "COURSE" and normalized(x.title) == normalized(f.title)
                ),
                None,
            )
            if not existing and f.kind == "COURSE"
            else None
        )
        same_courses = (
            [
                x
                for x in s.items
                if x.kind == "COURSE"
                and x.status in ("PENDING", "IN_PROGRESS")
                and normalized(x.title) == normalized(f.title)
            ]
            if not existing and f.kind == "COURSE" and not reused_draft_course
            else []
        )
        reused_existing_course = (
            same_courses[0] if len(same_courses) == 1 and not (near and score >= 0.65) else None
        )
        allow_append_course = False
        if reused_draft_course:
            item = reused_draft_course
            if not item.description and f.description:
                item.description = f.description
            allow_append_course = True
            if near and score >= 0.65:
                message = "很可能与已有事项重复" if score >= 0.90 else "可能与已有事项重复"
                d.ambiguities.append(
                    issue(item.id, "duplicate", message + "「" + near.title + "」，请确认是否另存。")
                )
        elif reused_existing_course:
            item = reused_existing_course.model_copy(deep=True)
            if not item.description and f.description:
                item.description = f.description
            allow_append_course = True
            upsert(d, "ITEM", item, reused_existing_course)
        elif existing:
            item = next(
                (i for i in values(d, "ITEM") if i.id == existing.id), existing.model_copy(deep=True)
            )
            for field in (
                "description",
                "location",
                "deadlineAt",
                "earliestStartAt",
                "executionWindows",
                "reminderMinutes",
                "importance",
            ):
                if getattr(f, field) is not None:
                    setattr(item, field, getattr(f, field))
            if f.originalTitle:
                item.title = f.title
            if f.minutes and item.kind in ("FLEXIBLE", "PROJECT"):
                steps = [
                    x.model_copy(deep=True)
                    for x in s.steps
                    if x.itemId == item.id and x.status != "CANCELLED"
                ]
                set_minutes(item, f.minutes, steps)
                for x in steps:
                    if x.status != "COMPLETED":
                        upsert(d, "STEP", x, x)
            upsert(d, "ITEM", item, existing)
        else:
            amount = duration(f) if f.kind in ("FLEXIBLE", "PROJECT") else None
            course_by_id = {x.id: x for x in s.items + values(d, "ITEM") if x.kind == "COURSE"}
            related = [
                x
                for x in course_by_id.values()
                if f.relatedCourse and normalized(f.relatedCourse) == normalized(x.title)
            ]
            item = Item(
                id=uid(),
                kind=f.kind,
                title=f.title,
                description=f.description or "",
                status="PENDING",
                location=f.location,
                relatedCourseId=related[0].id if len(related) == 1 and f.kind != "COURSE" else None,
                deadlineAt=f.deadlineAt,
                estimatedMinutes=amount,
                remainingMinutes=amount,
                priority=f.importance if f.importance is not None else 50,
                prioritySource="AUTO",
                importance=f.importance if f.importance is not None else 50,
                earliestStartAt=f.earliestStartAt,
                executionWindows=_merge_intervals(f.executionWindows or []),
                reminderMinutes=f.reminderMinutes,
                sessionPolicy=session(s.preferences, f.splittable, f.maxSession),
                revision=1,
            )
            if near and score >= 0.65:
                message = "很可能与已有事项重复" if score >= 0.90 else "可能与已有事项重复"
                d.ambiguities.append(
                    issue(item.id, "duplicate", message + "「" + near.title + "」，请确认是否另存。")
                )
            upsert(d, "ITEM", item, existing)
        for note in notes:
            if "缺少" in note:
                d.ambiguities.append(
                    issue(item.id, "startAt" if f.kind == "FIXED" else "deadlineAt", note)
                )
            else:
                d.notices.append(note)
        for question in f.questions:
            d.ambiguities.append(issue(item.id, "review", question, existing is not None))
        if f.kind == "FIXED":
            fixed(d, item, f, s)
            if not any(b.itemId == item.id for b in values(d, "BLOCK")):
                item.pendingTime = facts(f, s, reference, images)
            else:
                item.pendingTime = None
        elif f.kind == "COURSE":
            course(d, item, f, s, existing, allow_append=allow_append_course)
        else:
            if f.steps and not existing:
                set_steps(d, item, f.steps, s, f.minutes)
            if (
                not existing
                and item.estimatedMinutes
                and not f.minutes
                and not any(p.minutes for p in f.steps)
            ):
                d.autoEstimateItemIds.append(item.id)
            if not item.estimatedMinutes:
                d.ambiguities.append(issue(item.id, "estimatedMinutes", "请补充预计用时。"))
            if not existing:
                hint = facts(f, s, reference, images)
                if not any(
                    (
                        f.autoPlan,
                        f.deadlineAt,
                        f.earliestStartAt,
                        f.executionWindows,
                        any(p.deadlineAt or p.earliestStartAt or p.executionWindows for p in f.steps),
                    )
                ):
                    item.pendingTime = hint
                elif (
                    f.autoPlan
                    and not item.executionWindows
                    and not item.deadlineAt
                    and not item.earliestStartAt
                ):
                    window = pending_window(hint, zone(s.preferences.timezone))
                    if window:
                        item.executionWindows = [window]
    patch_calendar(d, s, found.calendar)
    reconcile_courses(d, s)
    explicit_windows = [
        w
        for f in found.items
        if f.kind in ("FLEXIBLE", "PROJECT")
        for w in (f.executionWindows or []) + [u for p in f.steps for u in (p.executionWindows or [])]
    ]
    _unlock_explicit_windows(d, s, explicit_windows)
    summarize(d)
    return d


def summarize(d: Draft):
    count = sum(
        isinstance(o, (UpsertItem, UpsertCourseException))
        or isinstance(o, DeleteDraftObject)
        and o.targetType == "ITEM"
        for o in d.operations
    )
    d.summary = (
        f"识别到 {count} 项内容，{sum(a.blocking for a in d.ambiguities)} 处待核对。"
        if count
        else "未发现可直接导入的行动事项。"
    )


def overlay(s: Snapshot, d: Draft) -> Snapshot:
    if d.baseRevision != s.revision:
        raise stale()
    result = s.model_copy(deep=True)
    overlay_calendar(result, d)
    if d.temporaryPreferences:
        result.preferences = d.temporaryPreferences.model_copy(deep=True)
    touched = set()
    for o in d.operations:
        deletion = isinstance(o, DeleteDraftObject)
        kind = o.targetType if deletion else o.op[7:]
        ident = o.targetId if deletion else o.value.id
        rows = getattr(result, GROUP[kind])
        previous = next((x for x in rows if x.id == ident), None)
        if (previous.revision if previous else None) != o.expectedRevision:
            raise stale()
        check((kind, ident) not in touched, "预览含重复变更。")
        touched.add((kind, ident))
        if previous:
            rows.remove(previous)
        if not deletion:
            rows.append(o.value.model_copy(deep=True))
        elif kind == "ITEM":
            result.blocks = [b for b in result.blocks if b.itemId != ident]
            result.steps = [x for x in result.steps if x.itemId != ident]
            result.courseRules = [r for r in result.courseRules if r.itemId != ident]
            for i in result.items:
                if i.relatedCourseId == ident:
                    i.relatedCourseId = None
        elif kind == "STEP":
            check(
                previous and any(i.id == previous.itemId for i in values(d, "ITEM")),
                "请先核对待删除步骤所属的任务。",
            )
            check(
                previous
                and previous.status in ("PENDING", "IN_PROGRESS")
                and not any(
                    b.stepId == ident
                    and b.status in ("ACTIVE", "BLOCKED")
                    and b.endAt > s.now
                    and (b.mobility != "MOVABLE" or b.startAt < s.now)
                    for b in result.blocks
                ),
                "已完成、开始或锁定的步骤不能被删除。",
            )
            result.blocks = [b for b in result.blocks if b.stepId != ident]
    parents = {x.itemId for x in result.steps if x.status != "CANCELLED"}
    replaced = {
        i.id
        for i in values(d, "ITEM")
        if i.id in parents and not any(x.itemId == i.id and x.status != "CANCELLED" for x in s.steps)
    }
    for b in result.blocks:
        if (
            b.itemId in replaced
            and b.stepId is None
            and b.status in ("ACTIVE", "BLOCKED")
            and b.endAt > s.now
        ):
            check(b.mobility == "MOVABLE" and b.startAt >= s.now, "请先处理父任务已开始或锁定的时段。")
            b.status = "INVALIDATED"
    bind_existing(result, d)
    result.blocks = [b for b in result.blocks if b.source != "COURSE"]
    rules = {r.id for r in result.courseRules}
    changed = {
        op.value.id
        for op in d.operations
        if isinstance(op, UpsertCourseRule) and op.expectedRevision is not None
    }
    terms = {t.id: t for t in result.semesters}
    dates = {
        r.id: {
            terms[r.semesterId].week1Monday + timedelta(days=(w - 1) * 7 + r.weekday - 1) for w in r.weeks
        }
        for r in result.courseRules
        if r.id in changed and r.semesterId in terms
    }
    result.courseExceptions = [
        e
        for e in result.courseExceptions
        if e.ruleId in rules and (e.ruleId not in dates or e.originalLocalDate in dates[e.ruleId])
    ]
    steps = {v.id: v for v in result.steps}
    affected = set(d.dependencyReplaceItemIds)
    check(
        all(
            e.predecessorId in steps
            and e.successorId in steps
            and steps[e.predecessorId].itemId in affected
            for e in d.dependencies
        ),
        "依赖变化缺少关联的父任务。",
    )
    result.dependencies = [
        e
        for e in result.dependencies
        if e.predecessorId in steps
        and e.successorId in steps
        and steps[e.predecessorId].itemId not in affected
    ] + d.dependencies
    return result


def initial_request(s: Snapshot, d: Draft, request_id: str) -> PlanRequest | None:
    if any(a.blocking for a in d.ambiguities) or not d.operations and not d.temporaryPreferences:
        return None
    over = overlay(s, d)
    items = values(d, "ITEM")
    if d.planItemId:
        check(d.wholePlan and any(i.id == d.planItemId for i in items), "请重新选择需要规划的任务。")
    if (
        items
        and not d.temporaryPreferences
        and all(i.pendingTime or i.pendingCourses for i in items)
        and all(o.op in ("UPSERT_ITEM", "UPSERT_STEP") for o in d.operations)
    ):
        return None
    return PlanRequest(
        requestId=request_id,
        baseRevision=s.revision,
        snapshot=over,
        reason="MANUAL" if d.wholePlan else "INITIAL",
        affectedItemIds=[d.planItemId] if d.planItemId else [],
    )


def _extra_entries(d: Draft) -> list[tuple[str, object]]:
    entries: list[tuple[str, object]] = []
    for op in d.operations:
        if isinstance(op, UpsertCourseException):
            entries.append(("COURSE_CHANGE", op))
        elif isinstance(op, DeleteDraftObject) and op.targetType == "ITEM":
            entries.append(("CANCEL_ITEM", op))
    for q in d.ambiguities:
        if q.courseChange is not None:
            entries.append(("COURSE_CHANGE_PENDING", q))
    return entries


def refine_context(d: Draft, s: Snapshot | None = None) -> list[dict]:
    out = []
    for index, i in enumerate(values(d, "ITEM"), 1):
        brief = i.model_dump(
            mode="json",
            include={
                "title",
                "description",
                "kind",
                "estimatedMinutes",
                "deadlineAt",
                "earliestStartAt",
                "executionWindows",
                "importance",
                "prioritySource",
                "priority",
                "sessionPolicy",
                "location",
                "reminderMinutes",
            },
        )
        brief = {k: v for k, v in brief.items() if v is not None and v != [] and v != ""}
        if "description" in brief:
            brief["description"] = brief["description"][:500]
        if i.kind == "COURSE":
            for key in ("sessionPolicy", "importance", "prioritySource", "priority"):
                brief.pop(key, None)
        brief["index"] = index
        steps = [x for x in values(d, "STEP") if x.itemId == i.id]
        indexes = {x.id: j for j, x in enumerate(steps, 1)}
        brief["steps"] = [
            {
                "step": j,
                "title": x.title,
                "minutes": x.estimatedMinutes,
                "status": x.status,
                "remaining": x.remainingMinutes,
                "description": x.description[:240],
                "deadlineAt": x.deadlineAt.isoformat() if x.deadlineAt else None,
                "after": [
                    indexes[e.predecessorId]
                    for e in d.dependencies
                    if e.successorId == x.id and e.predecessorId in indexes
                ],
            }
            for j, x in enumerate(steps, 1)
        ]
        if i.relatedCourseId:
            brief["relatedCourse"] = next(
                (
                    x.title
                    for x in values(d, "ITEM") + (s.items if s else [])
                    if x.id == i.relatedCourseId
                ),
                "",
            )
        rules = sessions(d, i)
        if rules:
            parts = [
                {
                    "slot": k,
                    **r.model_dump(
                        mode="json",
                        include={
                            "weekday",
                            "weeks",
                            "teacher",
                            "startPeriod",
                            "endPeriod",
                            "location",
                            "parity",
                        },
                    ),
                }
                for k, r in enumerate(rules, 1)
            ]
            if len(rules) == 1:
                brief.update(parts[0])
            else:
                brief["sessions"] = parts
        issues = [q for q in d.ambiguities if q.targetId == i.id]
        if issues:
            brief["toCheck"] = [dict(field=q.field, message=q.message) for q in issues[:5]]
        if i.pendingTime:
            brief["timeUnspecified"] = True
            brief["pendingTime"] = i.pendingTime.model_dump(mode="json", exclude_none=True)
        for q in issues:
            if q.field == "endAt" and q.proposedValue:
                brief["startAt"] = q.proposedValue
        for b in values(d, "BLOCK"):
            if b.itemId == i.id:
                brief.update(b.model_dump(mode="json", include={"startAt", "endAt"}))
        out.append(brief)
    by_item = {i.id: i for i in s.items} if s else {}
    by_rule = {r.id: r for r in s.courseRules} if s else {}
    for index, (kind, entry) in enumerate(_extra_entries(d), len(out) + 1):
        if kind == "COURSE_CHANGE":
            exc = entry.value
            rule = by_rule.get(exc.ruleId)
            course_item = by_item.get(rule.itemId) if rule else None
            out.append(
                {
                    "index": index,
                    "entryType": kind,
                    "title": course_item.title if course_item else "",
                    **exc.model_dump(
                        mode="json",
                        include={"originalLocalDate", "action", "startAt", "endAt", "location"},
                    ),
                }
            )
        elif kind == "CANCEL_ITEM":
            target_item = by_item.get(entry.targetId)
            out.append(
                {
                    "index": index,
                    "entryType": kind,
                    "targetType": entry.targetType,
                    "title": target_item.title if target_item else "",
                }
            )
        else:
            course_item = by_item.get(entry.targetId or "")
            out.append(
                {
                    "index": index,
                    "entryType": kind,
                    "title": course_item.title if course_item else "",
                    "message": entry.message,
                    **entry.courseChange.model_dump(
                        mode="json",
                        include={"originalLocalDate", "action", "startAt", "endAt", "location"},
                    ),
                }
            )
    return out


def _mentioned_weekdays(text: str) -> list[int]:
    days: list[int] = []
    for match in re.finditer(r"(?:周|星期)([一二三四五六日天])", text):
        day = "一二三四五六日".find(match[1].replace("天", "日")) + 1
        if day > 0 and day not in days:
            days.append(day)
    return days


def _course_targets(rules: list[Session], e: Edit, instruction: str) -> list[Session]:
    if not rules:
        return []
    if len(rules) == 1:
        check((e.slot or e.step or 1) == 1, "未找到指定的课次。")
        return [rules[0]]
    slot_idx = e.slot or e.step
    if slot_idx:
        check(slot_idx <= len(rules), "未找到指定的课次。")
        return [rules[slot_idx - 1]]
    for day in _mentioned_weekdays(instruction):
        matched = [r for r in rules if r.weekday == day]
        if len(matched) == 1:
            return matched
    if e.weekday is not None:
        matched = [r for r in rules if r.weekday == e.weekday]
        if len(matched) == 1:
            return matched
    if re.search(r"全部|所有|统一|都|每次|每一", instruction):
        return rules
    if not any(
        (e.teacher, e.location, e.weekday, e.startPeriod, e.endPeriod, e.weeks, e.parity, e.clear)
    ):
        return rules
    check(False, "该课程有多个课次，请说明要调整星期几或第几节。")
    return []


def _refine_extra(d: Draft, s: Snapshot, kind: str, entry, e: Edit, instruction: str):
    if e.remove:
        check(
            re.search(r"删|移除|不要|去掉|忽略|取消|去除|不用|保留|不调|不停", instruction),
            "请明确需要移除的内容。",
        )
        if kind == "COURSE_CHANGE_PENDING":
            d.ambiguities = [a for a in d.ambiguities if a is not entry]
        else:
            d.operations = [o for o in d.operations if o is not entry]
        return
    if kind == "CANCEL_ITEM":
        check(False, "请说明是否保留该项安排。")
        return
    if kind == "COURSE_CHANGE":
        exc = entry.value
        rule = next((r for r in s.courseRules if r.id == exc.ruleId), None)
        course_id = rule.itemId if rule else ""
        if e.originalLocalDate is not None and e.originalLocalDate != exc.originalLocalDate:
            new_rule = _match_course_rule(s, course_id, e.originalLocalDate)
            check(new_rule, "未找到对应日期的原课次，请核对日期。")
            exc.originalLocalDate = e.originalLocalDate
            exc.ruleId = new_rule.id
            previous = next(
                (
                    v
                    for v in s.courseExceptions
                    if v.ruleId == new_rule.id and v.originalLocalDate == exc.originalLocalDate
                ),
                None,
            )
            exc.id = previous.id if previous else uid()
            exc.revision = previous.revision if previous else 1
            entry.expectedRevision = previous.revision if previous else None
        if e.action is not None:
            exc.action = e.action
        if e.location is not None:
            exc.location = e.location
        if exc.action == "CANCEL":
            exc.startAt = None
            exc.endAt = None
            return
        if e.startAt is not None or e.endAt is not None:
            old_span = exc.endAt - exc.startAt if exc.startAt and exc.endAt else None
            exc.startAt = e.startAt or exc.startAt
            exc.endAt = e.endAt or (exc.startAt + old_span if exc.startAt and old_span else exc.endAt)
        check(
            exc.startAt and exc.endAt and exc.startAt < exc.endAt and exc.endAt > s.now,
            "请提供有效的调课起止时间。",
        )
        return
    # COURSE_CHANGE_PENDING: fill in missing course-change fields and promote to operation when complete.
    hint = entry.courseChange
    if e.action is not None:
        hint.action = e.action
    if e.originalLocalDate is not None:
        hint.originalLocalDate = e.originalLocalDate
    if e.startAt is not None:
        hint.startAt = e.startAt
    if e.endAt is not None:
        hint.endAt = e.endAt
    if e.location is not None:
        hint.location = e.location
    if hint.action == "CANCEL":
        hint.startAt = None
        hint.endAt = None
    rule = _match_course_rule(s, entry.targetId or "", hint.originalLocalDate)
    ready = bool(
        rule
        and (
            hint.action == "CANCEL"
            or (hint.startAt and hint.endAt and hint.startAt < hint.endAt and hint.endAt > s.now)
        )
    )
    if ready and rule and hint.originalLocalDate:
        check(
            not any(
                v.ruleId == rule.id and v.originalLocalDate == hint.originalLocalDate
                for v in values(d, "COURSE_EXCEPTION")
            ),
            "同一课次已有变更记录。",
        )
        previous = next(
            (
                v
                for v in s.courseExceptions
                if v.ruleId == rule.id and v.originalLocalDate == hint.originalLocalDate
            ),
            None,
        )
        upsert(
            d,
            "COURSE_EXCEPTION",
            CourseException(
                id=previous.id if previous else uid(),
                ruleId=rule.id,
                originalLocalDate=hint.originalLocalDate,
                action=hint.action,
                startAt=hint.startAt if hint.action == "MOVE" else None,
                endAt=hint.endAt if hint.action == "MOVE" else None,
                location=hint.location if hint.action == "MOVE" else None,
                revision=previous.revision if previous else 1,
            ),
            previous,
        )
        d.ambiguities = [a for a in d.ambiguities if a is not entry]


def edit_policy(p: SessionPolicy, e: Edit, remaining: int | None = None):
    if e.splittable is not None:
        p.splittable = e.splittable
    if e.maxSession is not None:
        p.maxMinutes = e.maxSession
        p.preferredMinutes = min(p.preferredMinutes, p.maxMinutes)
        p.minMinutes = min(p.minMinutes, p.preferredMinutes)
    elif e.splittable is False and remaining and remaining > p.maxMinutes:
        p.maxMinutes = min(1440, remaining)


def _preview_blocks(previous: Draft, s: Snapshot) -> list[Block]:
    current = {b.id: b for b in s.blocks if b.status in ("ACTIVE", "BLOCKED") and b.endAt > s.now}
    if previous.plan:
        for o in previous.plan.operations:
            if o.op == "CREATE_BLOCK":
                current[o.block.id] = o.block
            elif o.op == "REMOVE_BLOCK":
                current.pop(o.blockId, None)
            elif o.blockId in current:
                current[o.blockId] = current[o.blockId].model_copy(
                    update={"startAt": o.startAt, "endAt": o.endAt}
                )
    return list(current.values())


def _extend_session_caps(
    d: Draft,
    s: Snapshot,
    previous: Draft,
    added_rules: list[AvailabilityRule],
    instruction: str,
    explicit_max: set[tuple[str, str | None]],
) -> None:
    """When the user asks to extend continuously or merge segments, relax maxMinutes on matching units."""
    want_merge = bool(re.search(r"合并|连成|连在一起|不分段|不要分段", instruction))
    want_extend = want_merge or bool(re.search(r"延长|顺延|接续|接着", instruction))
    if not want_extend:
        return
    tz = zone(s.preferences.timezone)
    pref = d.temporaryPreferences or s.preferences
    daily_cap = min(1440, pref.maxDailyTaskMinutes)
    unlocked_ranges = [
        (r.localDate, r.startMinute, r.endMinute)
        for r in added_rules
        if r.localDate is not None and r.kind == "AVAILABLE"
    ]
    if not want_merge and not unlocked_ranges:
        return
    blocks = _preview_blocks(previous, s)
    unscheduled_keys = (
        {(u.itemId, u.stepId) for u in previous.plan.unscheduled} if previous.plan else set()
    )
    by_unit: dict[tuple[str, str | None], list[Block]] = {}
    for b in blocks:
        by_unit.setdefault((b.itemId, b.stepId), []).append(b)
    for item in values(d, "ITEM"):
        if item.kind not in ("FLEXIBLE", "PROJECT"):
            continue
        parts = [x for x in values(d, "STEP") if x.itemId == item.id and x.status != "CANCELLED"]
        targets: list[tuple[str | None, Item | Step]] = (
            [(x.id, x) for x in parts if x.status in ("PENDING", "IN_PROGRESS")]
            if parts
            else [(None, item)]
        )
        for step_id, obj in targets:
            key = (item.id, step_id)
            if key in explicit_max:
                continue
            need = obj.remainingMinutes if obj.remainingMinutes is not None else obj.estimatedMinutes or 0
            if need <= obj.sessionPolicy.maxMinutes or need > daily_cap:
                continue
            unit_blocks = by_unit.get(key, [])
            touches_unlocked = False
            same_day_counts: dict = {}
            for b in unit_blocks:
                end_local = b.endAt.astimezone(tz)
                end_min = end_local.hour * 60 + end_local.minute
                if any(
                    day == end_local.date() and start_m <= end_min < end_m
                    for day, start_m, end_m in unlocked_ranges
                ):
                    touches_unlocked = True
                start_day = b.startAt.astimezone(tz).date()
                same_day_counts[start_day] = same_day_counts.get(start_day, 0) + 1
            if touches_unlocked or (
                want_merge and (any(c >= 2 for c in same_day_counts.values()) or key in unscheduled_keys)
            ):
                obj.sessionPolicy.maxMinutes = need


def refine(previous: Draft, s: Snapshot, patch: Refinement, instruction: str) -> Draft:
    if previous.baseRevision != s.revision:
        raise stale()
    d = previous.model_copy(deep=True)
    if d.replyOnly:
        d.replyOnly = False
    d.draftRevision += 1
    d.plan = None
    d.planDeferred = False
    d.ambiguities = [q for q in d.ambiguities if q.field != "instruction"]
    original = values(d, "ITEM")
    extras = _extra_entries(d)
    added_temp_rules: list[AvailabilityRule] = []
    if patch.temporary:
        previous_preferences = d.temporaryPreferences or s.preferences
        scoped = scoped_preferences(
            patch.temporary, instruction, s.now.astimezone(zone(s.preferences.timezone)).date()
        )
        proposed, messages = preferences(previous_preferences, scoped)
        # Models sometimes include an empty optional patch with unrelated field edits.
        if proposed != previous_preferences:
            added_temp_rules = [r for r in proposed.rules if r not in previous_preferences.rules]
            d.temporaryPreferences = proposed if proposed != s.preferences else None
        d.ambiguities.extend(m for m in messages if m.blocking or not patch.edits)
    unlocked_windows: list[Interval] = []
    edited_window_ids: set[str] = set()
    explicit_max: set[tuple[str, str | None]] = set()
    edits = list(patch.edits)
    if patch.batch:
        group = patch.batch
        check(
            re.search("都|全部|所有|统一|每|批量|一起|缺|没|没有|空白|一律|这些", instruction)
            or len(original) == 1,
            "请明确要一起调整的范围。",
        )
        for index, i in enumerate(original, 1):
            task = i.kind in ("FLEXIBLE", "PROJECT")
            if (group.scope == "TASKS" and not task) or (group.scope == "EVENTS" and i.kind != "FIXED"):
                continue
            data = group.model_dump(exclude={"scope", "onlyMissing"}, exclude_none=True)
            for field in list(data):
                if field in ("localDate", "endClock") and (
                    i.kind != "FIXED"
                    or group.onlyMissing
                    and (
                        not i.pendingTime
                        or getattr(i.pendingTime, "localDate" if field == "localDate" else "endMinute")
                        is not None
                    )
                ):
                    data.pop(field)
                elif field in ("deadlineAt", "autoPlan") and not task:
                    data.pop(field)
                elif field == "minutes" and (
                    i.kind == "COURSE"
                    or i.kind == "FIXED"
                    and group.onlyMissing
                    and (
                        not i.pendingTime or i.pendingTime.endMinute is not None or i.pendingTime.minutes
                    )
                ):
                    data.pop(field)
                elif (
                    group.onlyMissing
                    and field not in ("minutes", "autoPlan")
                    and getattr(i, field, None) is not None
                ):
                    data.pop(field)
            if data:
                edits.append(Edit(index=index, **data))
    if patch.allCourses:
        batch = patch.allCourses
        check(
            re.search("都|全部|所有|全体|每门|统一|整张|每一|各门|全校|缺|没填|空白|没写", instruction),
            "请明确哪些课程需要一起调整。",
        )
        for index, i in enumerate(original, 1):
            if i.kind != "COURSE":
                continue
            for slot, row in enumerate(sessions(d, i), 1):
                data = batch.model_dump(exclude={"onlyMissing"}, exclude_none=True)
                if batch.onlyMissing:
                    for field in list(data):
                        source = i if field == "reminderMinutes" else row
                        if getattr(source, field, None) or (field == "parity" and row.weeks):
                            data.pop(field)
                if data:
                    edits.append(Edit(index=index, slot=slot, **data))
    for e in edits:
        if e.index > len(original):
            extra_idx = e.index - len(original) - 1
            check(0 <= extra_idx < len(extras), "未找到指定的草稿事项。")
            kind, entry = extras[extra_idx]
            _refine_extra(d, s, kind, entry, e, instruction)
            continue
        item = original[e.index - 1]
        e = normalize_edit_time(e, item, instruction, original, s, d)
        parts = [x for x in values(d, "STEP") if x.itemId == item.id and x.status != "CANCELLED"]
        target_obj = item
        if e.step and item.kind != "COURSE":
            check(e.step <= len(parts), "未找到指定步骤。")
            target_obj = parts[e.step - 1]
            check(target_obj.status in ("PENDING", "IN_PROGRESS"), "已完成步骤不能通过 AI 改写。")
        if e.remove:
            check(
                re.search(r"删|移除|不要|去掉|忽略|取消|去除|不用", instruction), "请明确需要移除的内容。"
            )
            if item.kind == "COURSE":
                rules = sessions(d, item)
                if len(rules) > 1 and (e.slot or e.step or _mentioned_weekdays(instruction)):
                    drop_rules = {r.id for r in _course_targets(rules, e, instruction)}
                    if len(drop_rules) < len(rules):
                        d.operations = [
                            o
                            for o in d.operations
                            if not (isinstance(o, UpsertCourseRule) and o.value.id in drop_rules)
                        ]
                        if item.pendingCourses:
                            item.pendingCourses = [
                                r for r in item.pendingCourses if r.id not in drop_rules
                            ]
                        continue
                remove(d, item.id, s)
                continue
            if not e.step:
                remove(d, item.id, s)
                continue
            apply_step_edits(d, s, original, [StepEdit(index=e.index, action="REMOVE", step=e.step)])
            continue
        else:
            fields = {field for field in e.model_fields_set if getattr(e, field) is not None}
            if e.clear:
                check(
                    re.search("清空|移除|去掉|取消|不需要|删|无|不要|不限|没有", instruction),
                    "请明确说明需要清空的字段。",
                )
                for field in e.clear:
                    if field == "relatedCourse":
                        item.relatedCourseId = None
                    elif field != "teacher" and hasattr(target_obj, field):
                        setattr(
                            target_obj,
                            field,
                            [] if field == "executionWindows" else "" if field == "description" else None,
                        )
                fields.update(e.clear)
            if e.confirmDuplicate:
                check(
                    re.search("另存|仍然添加|不是重复|不是同一|重复也|保留两|单独添|都保留", instruction),
                    "请说明是否需要另存这条相似内容。",
                )
                fields.add("duplicate")
            if e.after is not None:
                check(
                    e.step and all(k <= len(parts) and k != e.step for k in e.after),
                    "请核对步骤编号和前置关系。",
                )
                d.dependencies = [edge for edge in d.dependencies if edge.successorId != target_obj.id]
                d.dependencies.extend(
                    Dependency(predecessorId=parts[k - 1].id, successorId=target_obj.id)
                    for k in dict.fromkeys(e.after)
                )
                if item.id not in d.dependencyReplaceItemIds:
                    d.dependencyReplaceItemIds.append(item.id)
            if e.relatedCourse and item.kind != "COURSE":
                choices = {
                    i.id
                    for i in s.items + original
                    if i.kind == "COURSE" and normalized(i.title) == normalized(e.relatedCourse)
                }
                check(len(choices) == 1, "没有找到唯一对应的课程，请补充课程全名。")
                item.relatedCourseId = next(iter(choices))
            # Do not allow incidental summarization or repetitive instructions to erase manual edits.
            if not re.search(r"命名|改名|名称|标题|叫做|名字|改叫", instruction) and not (
                e.step and e.title and e.title in instruction
            ):
                fields.discard("title")
            for field in ("title", "description", "deadlineAt", "earliestStartAt", "executionWindows"):
                if field in fields and getattr(e, field) is not None:
                    value = getattr(e, field)
                    if field == "executionWindows":
                        unlocked_windows.extend(value)
                        edited_window_ids.add(item.id)
                        value = _merge_intervals(value)
                    setattr(target_obj, field, value)
            if e.minutes and item.kind in ("FLEXIBLE", "PROJECT"):
                set_minutes(target_obj, e.minutes, parts if not e.step else None)
            edit_policy(
                target_obj.sessionPolicy,
                e,
                target_obj.remainingMinutes if e.step or not parts else None,
            )
            if e.maxSession is not None:
                explicit_max.add((item.id, target_obj.id if e.step and item.kind != "COURSE" else None))
            if not e.step or item.kind == "COURSE":
                for field in ("location", "importance", "reminderMinutes"):
                    if field in fields and getattr(e, field) is not None:
                        if field == "location" and item.kind == "COURSE" and len(sessions(d, item)) > 1:
                            continue
                        setattr(item, field, getattr(e, field))
                if e.importance is not None:
                    item.priority, item.prioritySource = e.importance, "USER"
                if e.replaceSteps is not None:
                    check(re.search(r"步骤|拆分|分解|拆解|子任务", instruction), "修改步骤需要明确要求。")
                    set_steps(d, item, e.replaceSteps, s, e.minutes)
                    parts = [x for x in values(d, "STEP") if x.itemId == item.id]
                if e.maxSession is not None or e.splittable is not None:
                    for part in parts:
                        if part.status != "COMPLETED":
                            edit_policy(part.sessionPolicy, e, part.remainingMinutes)
                            if e.maxSession is not None:
                                explicit_max.add((item.id, part.id))
                if item.kind == "COURSE":
                    rules = sessions(d, item)
                    if not rules and any(
                        a.field == "courseRule" and a.targetId == item.id for a in d.ambiguities
                    ):
                        item.pendingCourses = [
                            PendingCourse(
                                id=uid(),
                                semesterId=None,
                                weekday=None,
                                startPeriod=None,
                                endPeriod=None,
                                weeks=[],
                                parity=None,
                                teacher=None,
                                location=item.location,
                            )
                        ]
                        rules = sessions(d, item)
                    term = as_term(d.calendar) or term_for(s)
                    targets = _course_targets(rules, e, instruction)
                    for r in targets:
                        for field in ("weekday", "teacher", "location", "startPeriod", "endPeriod"):
                            if getattr(e, field) is not None:
                                setattr(r, field, getattr(e, field))
                        for field in ("teacher", "location"):
                            if field in e.clear:
                                setattr(r, field, None)
                        if e.startPeriod and (
                            not r.endPeriod or (not e.endPeriod and r.endPeriod < e.startPeriod)
                        ):
                            r.endPeriod = e.startPeriod
                        if r.startPeriod and r.endPeriod:
                            check(r.startPeriod <= r.endPeriod, "结束节次不能早于开始节次。")
                        if e.weeks or e.parity:
                            updated = weeks(e.weeks, e.parity, term.weekCount if term else 0)
                            if isinstance(r, PendingCourse):
                                r.parity = e.parity
                            else:
                                check(updated, "请说明需要上课的教学周。")
                            r.weeks = updated
                    if term and rules and all(bindable(r, term) for r in rules):
                        fields.add("courseRule")
                tz = zone(s.preferences.timezone)
                precise = e.startAt or e.endAt or e.localDate or e.startClock or e.endClock
                dated_note = item.kind == "FLEXIBLE" and item.pendingTime and not parts and not e.autoPlan
                if item.kind != "COURSE" and (precise or item.kind == "FIXED" and e.minutes):
                    if item.kind == "FIXED" or dated_note:
                        resolve_time(d, item, s, e, patch.publishedAt)
                        if dated_note and not item.pendingTime:
                            item.kind = "FIXED"
                            item.estimatedMinutes = item.remainingMinutes = None
                    else:
                        if e.startAt:
                            if e.endAt:
                                win = Interval(startAt=e.startAt, endAt=e.endAt)
                            elif item.remainingMinutes and not e.autoPlan:
                                win = Interval(
                                    startAt=e.startAt,
                                    endAt=e.startAt + timedelta(minutes=item.remainingMinutes),
                                )
                            else:
                                wall = e.startAt.astimezone(tz)
                                win = pending_window(
                                    PendingTime(
                                        localDate=wall.date(),
                                        startMinute=wall.hour * 60 + wall.minute,
                                        endMinute=None,
                                        minutes=None,
                                        relativeDay=None,
                                    ),
                                    tz,
                                )
                                check(win, "请补充任务执行时间。")
                            item.executionWindows = [win]
                            unlocked_windows.append(win)
                            edited_window_ids.add(item.id)
                        else:
                            base = (
                                item.pendingTime.model_copy(deep=True)
                                if item.pendingTime
                                else PendingTime(
                                    localDate=None,
                                    startMinute=None,
                                    endMinute=None,
                                    minutes=None,
                                    relativeDay=None,
                                )
                            )
                            if e.localDate:
                                base.localDate = e.localDate
                                base.relativeDay = None
                            elif not base.localDate and len(item.executionWindows or []) == 1:
                                w0 = item.executionWindows[0]
                                a0 = w0.startAt.astimezone(tz)
                                z0 = (w0.endAt - timedelta(seconds=1)).astimezone(tz)
                                if a0.date() == z0.date():
                                    base.localDate = a0.date()
                            if e.startClock:
                                base.startMinute = minute(e.startClock, None, tz)
                            if e.endClock:
                                base.endMinute = minute(e.endClock, None, tz)
                            if item.pendingTime and not e.autoPlan:
                                item.pendingTime = base
                            else:
                                window = pending_window(base, tz)
                                check(window, "请补充任务执行时间。")
                                item.executionWindows = [window]
                                unlocked_windows.append(window)
                                edited_window_ids.add(item.id)
            if item.kind in ("FLEXIBLE", "PROJECT"):
                tz = zone(s.preferences.timezone)
                if e.autoPlan is False:
                    item.pendingTime = item.pendingTime or PendingTime(
                        localDate=None, startMinute=None, endMinute=None, minutes=None, relativeDay=None
                    )
                elif (
                    e.autoPlan
                    or e.deadlineAt
                    or e.earliestStartAt
                    or e.executionWindows
                    or (e.startAt and not item.pendingTime)
                ):
                    if (
                        e.autoPlan
                        and item.pendingTime
                        and not (e.executionWindows or e.startAt or e.localDate)
                    ):
                        activate_pending(item, tz, s.now.astimezone(tz).date(), e.deadlineAt, e.earliestStartAt)
                    else:
                        item.pendingTime = None
            if e.minutes:
                fields.add("estimatedMinutes")
            d.ambiguities = [
                a for a in d.ambiguities if not (a.targetId == item.id and a.field in fields)
            ]
        if parts:
            item.remainingMinutes = sum(v.remainingMinutes for v in parts if v.status != "COMPLETED")
            item.estimatedMinutes = sum(v.estimatedMinutes for v in parts)
    if patch.stepEdits:
        if any(e.action == "REMOVE" for e in patch.stepEdits):
            check(
                re.search(r"删|移除|去掉|取消|省略|不要|不用|忽略|减掉|舍弃", instruction),
                "请明确需要移除的步骤。",
            )
        apply_step_edits(d, s, original, patch.stepEdits)
        for se in patch.stepEdits:
            if se.maxSession is not None and 1 <= se.index <= len(original) and se.step:
                parent = original[se.index - 1]
                cur_parts = [x for x in values(d, "STEP") if x.itemId == parent.id]
                if se.step <= len(cur_parts):
                    explicit_max.add((parent.id, cur_parts[se.step - 1].id))
            if not se.executionWindows:
                continue
            merged_step = _merge_intervals(se.executionWindows)
            unlocked_windows.extend(merged_step)
            if 1 <= se.index <= len(original):
                parent = original[se.index - 1]
                if parent.executionWindows:
                    parent.executionWindows = _merge_intervals(list(parent.executionWindows) + merged_step)
                    edited_window_ids.add(parent.id)
                for st in values(d, "STEP"):
                    if st.itemId == parent.id and st.executionWindows:
                        st.executionWindows = _merge_intervals(st.executionWindows)
    if patch.additions:
        check(
            not original
            and not extras
            or re.search("补|增加|加上|添加|漏|再来|还有|新建|另有|再安排", instruction),
            "请明确说明要增加的事项。",
        )
        check(all(f.intent == "NEW" for f in patch.additions), "只能补充新事项。")
        extra = create_draft(Findings(items=patch.additions), s, s.now, False)
        d.operations.extend(extra.operations)
        d.dependencies.extend(extra.dependencies)
        d.dependencyReplaceItemIds.extend(extra.dependencyReplaceItemIds)
        d.ambiguities.extend(extra.ambiguities)
        d.notices = (d.notices or []) + (extra.notices or [])
        d.autoEstimateItemIds = (d.autoEstimateItemIds or []) + (extra.autoEstimateItemIds or [])
    patch_calendar(d, s, patch.calendar)
    reconcile_courses(d, s)
    _unlock_explicit_windows(d, s, unlocked_windows)
    _sync_temp_available_to_windows(d, s, added_temp_rules, edited_window_ids)
    prior_rules = (previous.temporaryPreferences or s.preferences).rules
    current_rules = (d.temporaryPreferences or s.preferences).rules
    unlocked_rules = [r for r in current_rules if r not in prior_rules]
    _extend_session_caps(d, s, previous, unlocked_rules, instruction, explicit_max)
    allow_partial(d, s, patch.publishedAt)
    d.ambiguities.extend(issue(None, "instruction", q, False) for q in patch.questions)
    if (
        not edits
        and not patch.stepEdits
        and not patch.reply
        and not patch.temporary
        and not patch.questions
        and not patch.additions
        and not patch.calendar
        and not patch.publishedAt
    ):
        d.ambiguities.append(issue(None, "instruction", "没有识别到需要修改的字段。", False))
    # Validate even if an untimed or ambiguous proposal will skip the solver.
    owners = {x.id: x.itemId for x in s.steps + values(d, "STEP") if x.status != "CANCELLED"}
    for op in d.operations:
        if isinstance(op, DeleteDraftObject) and op.targetType == "STEP":
            owners.pop(op.targetId, None)
    check(
        all(owners.get(e.predecessorId) == owners.get(e.successorId) for e in d.dependencies),
        "前置步骤不属于同一任务。",
    )
    topology(owners, ((e.predecessorId, e.successorId) for e in d.dependencies))
    summarize(d)
    return d
