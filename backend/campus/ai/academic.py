"""Compose a proposed academic calendar and retain unplaced teaching sessions.

The model extracts facts only. Week arithmetic, period ordering, binding and
conversion to immutable course rules always use local, checked data.
"""

from __future__ import annotations

import re
from datetime import timedelta

from ..dto import (
    CalendarHint,
    CourseRule,
    Draft,
    Item,
    PendingCourse,
    Period,
    Semester,
    Snapshot,
    UpsertCourseRule,
    UpsertItem,
)
from ..scheduler.timebox import check, zone
from .semantics import uid
from .shapes import CalendarPatch

Session = CourseRule | PendingCourse


def term_for(s: Snapshot) -> Semester | None:
    if not s.semesters:
        return None
    current = s.now.astimezone(zone(s.preferences.timezone)).date()
    relevant = [
        t for t in s.semesters if t.week1Monday <= current < t.week1Monday + timedelta(weeks=t.weekCount)
    ]
    return relevant[0] if len(relevant) == 1 else s.semesters[0] if len(s.semesters) == 1 else None


def weeks(raw, parity, count: int) -> list[int]:
    result = raw if raw else list(range(1, count + 1)) if parity else []
    if parity in ("odd", "even"):
        result = [w for w in result if w % 2 == (1 if parity == "odd" else 0)]
    return sorted(set(result))


def course_items(d: Draft) -> list[Item]:
    return [o.value for o in d.operations if isinstance(o, UpsertItem) and o.value.kind == "COURSE"]


def sessions(d: Draft, item: Item) -> list[Session]:
    rules = [
        o.value for o in d.operations if isinstance(o, UpsertCourseRule) and o.value.itemId == item.id
    ]
    return [*rules, *(item.pendingCourses or [])]


def as_term(hint: CalendarHint | None) -> Semester | None:
    if not hint or not hint.week1Monday or not hint.weekCount:
        return None
    return Semester(**hint.model_dump())


def _minutes(raw: str) -> int:
    hours, minutes = map(int, raw.split(":"))
    return hours * 60 + minutes


def validate_calendar(hint: CalendarHint):
    if hint.week1Monday:
        check(
            2000 <= hint.week1Monday.year <= 2200 and hint.week1Monday.weekday() == 0,
            "第一教学周请填写周一的日期，也可以告诉我本周是第几周。",
        )
    end = index = 0
    for p in hint.periods:
        check(
            index < p.periodNo <= 99 and end <= p.startMinute < p.endMinute <= 1440,
            "请检查课程节次，时间应按节次递增且不能重叠。",
        )
        index, end = p.periodNo, p.endMinute


def _base_calendar(d: Draft, s: Snapshot) -> CalendarHint:
    if d.calendar:
        return d.calendar.model_copy(deep=True)
    pending = s.pendingCalendars or []
    ids = {r.semesterId for i in course_items(d) for r in sessions(d, i) if r.semesterId}
    if len(ids) == 1:
        selected = next((t for t in [*pending, *s.semesters] if t.id in ids), None)
        if selected:
            return CalendarHint(**selected.model_dump())
    active = term_for(s)
    if active:
        return CalendarHint(**active.model_dump())
    if len(pending) == 1:
        return pending[0].model_copy(deep=True)
    return CalendarHint(
        id=uid(),
        name="本学期",
        timezone=s.preferences.timezone,
        week1Monday=None,
        weekCount=None,
        periods=[],
    )


def preserves_courses(s: Snapshot, old: Semester, new: Semester | CalendarHint | None) -> bool:
    if not new or new.timezone != old.timezone or new.week1Monday != old.week1Monday:
        return False
    if not new.weekCount or new.weekCount < old.weekCount:
        return False
    covered = {
        n
        for r in s.courseRules
        if r.semesterId == old.id
        for n in range(r.startPeriod, min(99, r.endPeriod) + 1)
    }
    # Correcting an unused period is safe. Never retime an existing class in an import.
    return all(p in new.periods for p in old.periods if p.periodNo in covered)


def patch_calendar(d: Draft, s: Snapshot, patch: CalendarPatch | None):
    if not patch or not course_items(d):
        return
    if not any(
        (patch.week1Monday, patch.currentWeek, patch.weekCount, patch.name, patch.periods, patch.patterns)
    ):
        return
    hint = _base_calendar(d, s)
    monday = patch.week1Monday
    if patch.currentWeek:
        today = s.now.astimezone(zone(s.preferences.timezone)).date()
        derived = today - timedelta(days=today.weekday(), weeks=patch.currentWeek - 1)
        check(not monday or monday == derived, "第一周日期与当前周次不一致，请核对其中一项。")
        monday = derived
    if monday and hint.week1Monday and hint.week1Monday != monday and not d.calendar:
        # A newly supplied anchor must never move already confirmed courses.
        hint.id = uid()
        hint.name = "新学期"
        hint.weekCount = None
    hint.name = (patch.name or "").strip() or hint.name
    hint.week1Monday = monday or hint.week1Monday
    if patch.weekCount:
        hint.weekCount = patch.weekCount
        d.inferredWeekCount = False
    elif not hint.weekCount or d.inferredWeekCount:
        last = max((w for i in course_items(d) for r in sessions(d, i) for w in r.weeks), default=0)
        if last:
            hint.weekCount = max(last, patch.currentWeek or 0)
            d.inferredWeekCount = True
    if patch.currentWeek and hint.weekCount:
        check(patch.currentWeek <= hint.weekCount, "当前教学周超出了学期总周数。")
    periods = {p.periodNo: p for p in hint.periods}
    supplied = {}

    def put(no: int, a: int, z: int):
        check(0 <= a < z <= 1440, "请核对节次开始和结束时间。")
        period = Period(periodNo=no, startMinute=a, endMinute=z)
        check(no not in supplied or supplied[no] == period, "同一节课提供了两组不同时间。")
        supplied[no] = period

    for p in patch.periods:
        put(p.periodNo, _minutes(p.start), _minutes(p.end))
    for group in patch.patterns:
        check(group.first <= group.last, "请检查批量设置的起止节次。")
        start = _minutes(group.start)
        for number in range(group.first, group.last + 1):
            put(number, start, start + group.length)
            start += group.length + group.gap
    periods.update(supplied)
    hint.periods = sorted(periods.values(), key=lambda v: v.periodNo)
    validate_calendar(hint)
    existing = next((t for t in s.semesters if t.id == hint.id), None)
    if existing:
        check(
            preserves_courses(s, existing, hint),
            "这会改变已有课程的时间，请在学期设置中核对，或指定新学期的第一周。",
        )
    d.calendar = hint


def overlay_calendar(s: Snapshot, d: Draft):
    hint = d.calendar
    if not hint or not course_items(d):
        return
    validate_calendar(hint)
    term = as_term(hint)
    old = next((t for t in s.semesters if t.id == hint.id), None)
    if old:
        check(
            preserves_courses(s, old, term),
            "原学期已变化，请重新核对。",
        )
    pending = [t for t in s.pendingCalendars or [] if t.id != hint.id]
    if term:
        s.semesters = [t for t in s.semesters if t.id != term.id] + [term]
    else:
        pending.append(hint.model_copy(deep=True))
    s.pendingCalendars = pending


def bindable(r: Session, t: Semester | None) -> bool:
    return bool(
        t
        and r.weekday
        and r.startPeriod
        and r.endPeriod
        and r.startPeriod <= r.endPeriod
        and r.weeks
        and max(r.weeks) <= t.weekCount
        and {r.startPeriod, r.endPeriod}.issubset({p.periodNo for p in t.periods})
    )


def pending_rule(r: PendingCourse, item: Item, term: Semester) -> CourseRule | None:
    if not r.weeks and r.parity:
        r.weeks = weeks(None, r.parity, term.weekCount)
    if not bindable(r, term):
        return None
    return CourseRule(
        id=r.id,
        itemId=item.id,
        semesterId=term.id,
        weekday=r.weekday,
        startPeriod=r.startPeriod,
        endPeriod=r.endPeriod,
        weeks=r.weeks,
        teacher=r.teacher,
        location=r.location,
        revision=1,
    )


def bind_existing(s: Snapshot, d: Draft) -> None:
    """The same calendar must create the same busy time in the solver and local preview."""
    term = as_term(d.calendar)
    if not term or not course_items(d):
        return
    for item in s.items:
        if item.status not in ("PENDING", "IN_PROGRESS") or not item.pendingCourses:
            continue
        kept = []
        for row in item.pendingCourses:
            if row.semesterId != term.id:
                kept.append(row)
                continue
            bound = pending_rule(row.model_copy(deep=True), item, term)
            if bound:
                s.courseRules.append(bound)
            else:
                kept.append(row)
        item.pendingCourses = kept


def as_pending(r: CourseRule) -> PendingCourse:
    return PendingCourse(
        id=r.id,
        semesterId=None if r.semesterId == "unbound" else r.semesterId,
        weekday=r.weekday,
        startPeriod=r.startPeriod,
        endPeriod=r.endPeriod,
        weeks=r.weeks,
        parity=None,
        teacher=r.teacher,
        location=r.location,
    )


def reconcile_courses(d: Draft, s: Snapshot):
    """Promote complete slots and repair saved drafts from the old unbound-rule format."""
    items = course_items(d)
    if not items:
        return
    known = {t.id: t for t in s.semesters}
    proposed = as_term(d.calendar)
    if proposed:
        known[proposed.id] = proposed
    default = proposed if d.calendar else term_for(s)
    for item in items:
        changes = [
            o for o in d.operations if isinstance(o, UpsertCourseRule) and o.value.itemId == item.id
        ]
        pending = list(item.pendingCourses or [])
        if (
            not changes
            and not pending
            and any(q.targetId == item.id and q.field == "courseRule" for q in d.ambiguities)
        ):
            pending.append(
                PendingCourse(
                    id=uid(),
                    semesterId=None,
                    weekday=None,
                    startPeriod=None,
                    endPeriod=None,
                    weeks=[],
                    parity=None,
                    location=item.location,
                    teacher=None,
                )
            )
        for op in changes:
            rule = op.value
            if op.expectedRevision is not None:
                continue
            term = default if d.calendar else known.get(rule.semesterId) or default
            if bindable(rule, term):
                rule.semesterId = term.id
            else:
                d.operations.remove(op)
                pending.append(as_pending(rule))
        rest = []
        for r in pending:
            term = (
                default
                if d.calendar
                else known.get(r.semesterId) or (default if not r.semesterId else None)
            )
            if d.calendar:
                r.semesterId = d.calendar.id
            elif term:
                r.semesterId = term.id
            if r.startPeriod and r.endPeriod:
                check(r.startPeriod <= r.endPeriod, "结束节次不能早于开始节次。")
            rule = pending_rule(r, item, term) if term else None
            if not rule:
                rest.append(r)
                continue
            d.operations.append(
                UpsertCourseRule(op="UPSERT_COURSE_RULE", value=rule, expectedRevision=None)
            )
        if pending or item.pendingCourses is not None:
            item.pendingCourses = rest
        if not any(op.expectedRevision is not None for op in changes):
            d.ambiguities = [
                q
                for q in d.ambiguities
                if q.targetId != item.id or q.field not in ("semesterId", "courseRule")
            ]
    d.notices = [
        v
        for v in d.notices or []
        if not re.search(
            r"(?:学期|节次|周次).*(?:未提供|缺少|无法|未知|待补)|(?:缺少|未提供|没有|未设置|缺失|无法).*(?:学期|节次|周次)",
            v,
        )
    ]
