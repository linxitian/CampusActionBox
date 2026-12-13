"""Build and refine a proposal using whitelisted fields. Only the client owns mutations."""

from __future__ import annotations

from datetime import datetime, timedelta
import re

from ..dto import (
    Draft,
    Snapshot,
    Item,
    Block,
    CourseRule,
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
)
from ..boundary import stale
from ..scheduler.timebox import check, zone
from .semantics import (
    uid,
    issue,
    session,
    preferences,
    duration,
    breakdown,
    allocate,
    normalized,
    normalize_time,
    closest,
    unique_target,
)
from .shapes import Findings, Finding, Edit, Refinement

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
    d.operations.append(
        cls(op="UPSERT_" + name, value=value, expectedRevision=previous.revision if previous else None)
    )


def values(d: Draft, name: str):
    return [o.value for o in d.operations if o.op == "UPSERT_" + name]


def target(op):
    if isinstance(op, DeleteDraftObject):
        return op.targetId
    return getattr(op.value, "itemId", op.value.id)


def remove(d: Draft, id: str):
    children = {s.id for s in values(d, "STEP") if s.itemId == id}
    rules = {r.id for r in values(d, "COURSE_RULE") if r.itemId == id}
    d.operations = [
        o
        for o in d.operations
        if target(o) != id and not (isinstance(o, UpsertCourseException) and o.value.ruleId in rules)
    ]
    d.dependencies = [
        edge for edge in d.dependencies if not {edge.predecessorId, edge.successorId} & children
    ]
    d.dependencyReplaceItemIds = [x for x in d.dependencyReplaceItemIds if x != id]
    d.ambiguities = [a for a in d.ambiguities if a.targetId not in children | rules | {id}]


def set_steps(d: Draft, item: Item, parts, s: Snapshot, override: int | None = None):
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


def term_for(s: Snapshot):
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
    if existing and not old:
        d.ambiguities.append(issue(item.id, "weekday", "请选择需要更新的具体上课位置。"))
        return
    week_days = weeks(f.weeks, f.parity, term.weekCount if term else 0)
    if old and not week_days:
        week_days = old.weeks
    day = f.weekday or (old.weekday if old else None)
    first = f.startPeriod or (old.startPeriod if old else None)
    last = f.endPeriod or (old.endPeriod if old else first)
    if not term:
        d.ambiguities.append(issue(item.id, "semesterId", "请设置真实学期和节次后重新核对课程。"))
    if not (day and first and last and week_days):
        d.ambiguities.append(issue(item.id, "courseRule", "请补充上课星期、节次和实际教学周。"))
        return
    if term and (
        max(week_days) > term.weekCount
        or first > last
        or not {first, last}.issubset({p.periodNo for p in term.periods})
    ):
        d.ambiguities.append(issue(item.id, "courseRule", "节次或周次超出当前学期，请核对。"))
    if any(r.itemId == item.id and _same_rule(r, day, first, last, week_days) for r in values(d, "COURSE_RULE")):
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
    if not rule or (
        move and not (f.startAt and f.endAt and f.startAt < f.endAt and f.endAt > s.now)
    ):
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
        signature = (
            normalized(f.evidence),
            normalized(f.title),
            f.startAt,
            f.endAt,
            f.deadlineAt,
            f.weekday,
            f.startPeriod,
            tuple(sorted(f.weeks or [])),
            f.location,
            f.relatedCourse,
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
            d.operations.append(
                DeleteDraftObject(
                    op="DELETE_OBJECT",
                    targetType="ITEM",
                    targetId=existing.id,
                    expectedRevision=existing.revision,
                )
            )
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
            same_courses[0]
            if len(same_courses) == 1 and not (near and score >= 0.65)
            else None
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
            item = existing.model_copy(deep=True)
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
            if f.minutes:
                item.estimatedMinutes = item.remainingMinutes = f.minutes
            upsert(d, "ITEM", item, existing)
        else:
            amount = duration(f) if f.kind in ("FLEXIBLE", "PROJECT") else None
            course_by_id = {
                x.id: x for x in s.items + values(d, "ITEM") if x.kind == "COURSE"
            }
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
                executionWindows=f.executionWindows or [],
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
            d.ambiguities.append(issue(item.id, "review", question))
        if f.kind == "FIXED":
            fixed(d, item, f, s)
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
    summarize(d)
    return d


def summarize(d: Draft):
    count = sum(
        isinstance(o, (UpsertItem, DeleteDraftObject, UpsertCourseException)) for o in d.operations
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
            result.blocks = [b for b in result.blocks if b.stepId != ident]
    result.blocks = [b for b in result.blocks if b.source != "COURSE"]
    rules = {r.id for r in result.courseRules}
    result.courseExceptions = [e for e in result.courseExceptions if e.ruleId in rules]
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
    return PlanRequest(
        requestId=request_id, baseRevision=s.revision, snapshot=over, reason="INITIAL", affectedItemIds=[]
    )


def _extra_entries(d: Draft) -> list[tuple[str, object]]:
    entries: list[tuple[str, object]] = []
    for op in d.operations:
        if isinstance(op, UpsertCourseException):
            entries.append(("COURSE_CHANGE", op))
        elif isinstance(op, DeleteDraftObject):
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
                "estimatedMinutes",
                "deadlineAt",
                "location",
                "reminderMinutes",
            },
        )
        brief["index"] = index
        brief["steps"] = [
            {"step": j, "title": x.title, "minutes": x.estimatedMinutes}
            for j, x in enumerate((s for s in values(d, "STEP") if s.itemId == i.id), 1)
        ]
        rules = [r for r in values(d, "COURSE_RULE") if r.itemId == i.id]
        if len(rules) == 1:
            brief.update(
                rules[0].model_dump(
                    mode="json", include={"weekday", "weeks", "teacher", "startPeriod", "endPeriod"}
                )
            )
        elif len(rules) > 1:
            brief["sessions"] = [
                {
                    "slot": k,
                    **r.model_dump(
                        mode="json",
                        include={"weekday", "weeks", "teacher", "startPeriod", "endPeriod", "location"},
                    ),
                }
                for k, r in enumerate(rules, 1)
            ]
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


def _course_targets(rules: list[CourseRule], e: Edit, instruction: str) -> list[CourseRule]:
    if not rules:
        return []
    if len(rules) == 1:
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
    if e.weekday is None and e.startPeriod is None and e.endPeriod is None:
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


def edit_policy(p: SessionPolicy, e: Edit):
    if e.splittable is not None:
        p.splittable = e.splittable
    if e.maxSession is not None:
        p.maxMinutes = e.maxSession
        p.preferredMinutes = min(p.preferredMinutes, p.maxMinutes)
        p.minMinutes = min(p.minMinutes, p.preferredMinutes)


def refine(previous: Draft, s: Snapshot, patch: Refinement, instruction: str) -> Draft:
    if previous.baseRevision != s.revision:
        raise stale()
    d = previous.model_copy(deep=True)
    d.draftRevision += 1
    d.plan = None
    original = values(d, "ITEM")
    extras = _extra_entries(d)
    if patch.temporary:
        previous_preferences = d.temporaryPreferences or s.preferences
        proposed, messages = preferences(previous_preferences, patch.temporary)
        # Models sometimes include an empty optional patch with unrelated field edits.
        if proposed != previous_preferences:
            d.temporaryPreferences = proposed if proposed != s.preferences else None
        d.ambiguities.extend(m for m in messages if m.blocking or not patch.edits)
    for e in patch.edits:
        if e.index > len(original):
            extra_idx = e.index - len(original) - 1
            check(0 <= extra_idx < len(extras), "未找到指定的草稿事项。")
            kind, entry = extras[extra_idx]
            _refine_extra(d, s, kind, entry, e, instruction)
            continue
        item = original[e.index - 1]
        parts = [x for x in values(d, "STEP") if x.itemId == item.id]
        target_obj = item
        if e.step and item.kind != "COURSE":
            check(e.step <= len(parts), "未找到指定步骤。")
            target_obj = parts[e.step - 1]
        if e.remove:
            check(
                re.search(r"删|移除|不要|去掉|忽略|取消|去除|不用", instruction), "请明确需要移除的内容。"
            )
            if item.kind == "COURSE":
                rules = [x for x in values(d, "COURSE_RULE") if x.itemId == item.id]
                if len(rules) > 1 and (e.slot or e.step or _mentioned_weekdays(instruction)):
                    drop_rules = set(id(r) for r in _course_targets(rules, e, instruction))
                    if len(drop_rules) < len(rules):
                        d.operations = [
                            o
                            for o in d.operations
                            if not (isinstance(o, UpsertCourseRule) and id(o.value) in drop_rules)
                        ]
                        continue
                remove(d, item.id)
                continue
            if not e.step:
                remove(d, item.id)
                continue
            d.operations = [
                o for o in d.operations if not isinstance(o, UpsertStep) or o.value.id != target_obj.id
            ]
            d.dependencies = [
                v for v in d.dependencies if target_obj.id not in (v.predecessorId, v.successorId)
            ]
            parts.remove(target_obj)
        else:
            fields = set(e.model_fields_set)
            # Do not allow incidental summarization or repetitive instructions to erase manual edits.
            if not re.search(r"命名|改名|名称|标题|叫做|名字|改叫", instruction):
                fields.discard("title")
            for field in ("title", "description", "deadlineAt", "earliestStartAt", "executionWindows"):
                if field in fields and getattr(e, field) is not None:
                    setattr(target_obj, field, getattr(e, field))
            edit_policy(target_obj.sessionPolicy, e)
            if e.minutes:
                target_obj.estimatedMinutes = target_obj.remainingMinutes = e.minutes
                if parts and not e.step:
                    allocate(parts, e.minutes)
            if not e.step or item.kind == "COURSE":
                for field in ("location", "importance", "reminderMinutes"):
                    if field in fields and getattr(e, field) is not None:
                        setattr(item, field, getattr(e, field))
                if e.replaceSteps is not None:
                    check(re.search(r"步骤|拆分|分解|拆解|子任务", instruction), "修改步骤需要明确要求。")
                    set_steps(d, item, e.replaceSteps, s, e.minutes)
                    parts = [x for x in values(d, "STEP") if x.itemId == item.id]
                if e.maxSession:
                    for part in parts:
                        edit_policy(part.sessionPolicy, e)
                if item.kind == "COURSE":
                    rules = [x for x in values(d, "COURSE_RULE") if x.itemId == item.id]
                    term = term_for(s)
                    targets = _course_targets(rules, e, instruction)
                    for r in targets:
                        for field in ("weekday", "teacher", "location", "startPeriod", "endPeriod"):
                            if getattr(e, field) is not None:
                                setattr(r, field, getattr(e, field))
                        if e.startPeriod is not None or e.endPeriod is not None:
                            check(r.startPeriod <= r.endPeriod, "结束节次不能早于开始节次。")
                            if term:
                                check(
                                    {r.startPeriod, r.endPeriod}.issubset({p.periodNo for p in term.periods}),
                                    "节次超出当前学期设置，请核对。",
                                )
                        if e.weeks or e.parity:
                            r.weeks = weeks(e.weeks, e.parity, term.weekCount if term else 0)
                            check(r.weeks, "请说明需要上课的教学周。")
                            if term:
                                check(max(r.weeks) <= term.weekCount, "教学周超出当前学期。")
                    if term and all(
                        r.startPeriod <= r.endPeriod
                        and {r.startPeriod, r.endPeriod}.issubset({p.periodNo for p in term.periods})
                        and r.weeks
                        and max(r.weeks) <= term.weekCount
                        for r in rules
                    ):
                        fields.add("courseRule")
                if e.startAt or e.endAt:
                    if item.kind == "FIXED":
                        b = next((x for x in values(d, "BLOCK") if x.itemId == item.id), None)
                        if b:
                            duration = b.endAt - b.startAt
                            b.startAt = e.startAt or b.startAt
                            b.endAt = e.endAt or b.startAt + duration
                            check(b.startAt < b.endAt, "结束时间必须晚于开始。")
                        else:
                            start = next(
                                (
                                    q.proposedValue
                                    for q in d.ambiguities
                                    if q.targetId == item.id and q.field == "endAt" and q.proposedValue
                                ),
                                None,
                            )
                            left = e.startAt or (datetime.fromisoformat(start) if start else None)
                            check(left and e.endAt and left < e.endAt, "请一起给出开始和结束时间。")
                            upsert(
                                d,
                                "BLOCK",
                                Block(
                                    id=uid(),
                                    itemId=item.id,
                                    stepId=None,
                                    startAt=left,
                                    endAt=e.endAt,
                                    mobility="IMMUTABLE",
                                    source="AI",
                                    status="ACTIVE",
                                    revision=1,
                                ),
                            )
                    else:
                        from ..dto import Interval

                        check(e.startAt and (e.endAt or item.remainingMinutes), "请补充任务执行时间。")
                        item.executionWindows = [
                            Interval(
                                startAt=e.startAt,
                                endAt=e.endAt or e.startAt + timedelta(minutes=item.remainingMinutes),
                            )
                        ]
            if e.minutes:
                fields.add("estimatedMinutes")
            d.ambiguities = [
                a for a in d.ambiguities if not (a.targetId == item.id and a.field in fields)
            ]
        if parts:
            item.remainingMinutes = sum(v.remainingMinutes for v in parts)
            item.estimatedMinutes = sum(v.estimatedMinutes for v in parts)
    d.ambiguities.extend(issue(None, "instruction", q, False) for q in patch.questions)
    if not patch.edits and not patch.temporary and not patch.questions:
        d.ambiguities.append(issue(None, "instruction", "没有识别到需要修改的字段。", False))
    summarize(d)
    return d
