"""Apply course sessions, one-off changes and cancellations to a proposal."""

from __future__ import annotations

import re

from ..dto import (
    Ambiguity,
    CourseChangeHint,
    CourseException,
    CourseRule,
    Draft,
    Item,
    PendingCourse,
    Snapshot,
    UpsertCourseException,
    UpsertCourseRule,
)
from ..scheduler.timebox import check
from .academic import Session, as_term, bindable, sessions, term_for, weeks
from .draft_ops import remove, upsert, values
from .semantics import issue, uid
from .shapes import Edit, Finding


def same_rule(rule: CourseRule, day: int, first: int, last: int, week_days: list[int]) -> bool:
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
        r.itemId == item.id and same_rule(r, day, first, last, week_days)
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


def edit_extra(d: Draft, s: Snapshot, kind: str, entry, e: Edit, instruction: str):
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
        _edit_exception(s, entry, e)
    else:
        _complete_exception(d, s, entry, e)


def _edit_exception(s: Snapshot, entry: UpsertCourseException, e: Edit) -> None:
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


def _complete_exception(d: Draft, s: Snapshot, entry: Ambiguity, e: Edit) -> None:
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


def remove_course(d: Draft, item: Item, s: Snapshot, e: Edit, instruction: str) -> None:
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
                item.pendingCourses = [r for r in item.pendingCourses if r.id not in drop_rules]
            return
    remove(d, item.id, s)


def _update_session(r: Session, e: Edit, count: int) -> None:
    for field in ("weekday", "teacher", "location", "startPeriod", "endPeriod"):
        if getattr(e, field) is not None:
            setattr(r, field, getattr(e, field))
    for field in ("teacher", "location"):
        if field in e.clear:
            setattr(r, field, None)
    if e.startPeriod and (not r.endPeriod or (not e.endPeriod and r.endPeriod < e.startPeriod)):
        r.endPeriod = e.startPeriod
    if r.startPeriod and r.endPeriod:
        check(r.startPeriod <= r.endPeriod, "结束节次不能早于开始节次。")
    if e.weeks or e.parity:
        updated = weeks(e.weeks, e.parity, count)
        if isinstance(r, PendingCourse):
            r.parity = e.parity
        else:
            check(updated, "请说明需要上课的教学周。")
        r.weeks = updated


def edit_course(d: Draft, item: Item, s: Snapshot, e: Edit, instruction: str) -> bool:
    rules = sessions(d, item)
    if not rules and any(a.field == "courseRule" and a.targetId == item.id for a in d.ambiguities):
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
        _update_session(r, e, term.weekCount if term else 0)
    return bool(term and rules and all(bindable(r, term) for r in rules))
