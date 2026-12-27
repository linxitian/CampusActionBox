"""Normalize recognition findings, resolve identities and construct an initial proposal."""

from __future__ import annotations

import re
from datetime import datetime

from ..dto import (
    Block,
    DeleteDraftObject,
    Draft,
    Interval,
    Item,
    PendingTime,
    Snapshot,
    UpsertCourseException,
)
from ..scheduler.timebox import zone
from .academic import patch_calendar, reconcile_courses, term_for, weeks
from .course_edits import changed_course, course, same_rule
from .draft_ops import remove, set_minutes, set_steps, summarize, upsert, values
from .draft_windows import merge_intervals, unlock_explicit_windows
from .partial import facts, pending_window, time_point
from .semantics import closest, duration, issue, normalize_time, normalized, session, uid, unique_target
from .shapes import Finding, Findings


def fixed(
    draft: Draft, i: Item, finding: Finding, snapshot: Snapshot, reference: datetime | None, images: bool
):
    previous = next(
        (
            b
            for b in snapshot.blocks
            if b.itemId == i.id and b.status == "ACTIVE" and b.mobility == "IMMUTABLE"
        ),
        None,
    )
    if previous:
        previous = next((b for b in values(draft, "BLOCK") if b.id == previous.id), previous)
        if finding.startAt and not finding.endAt:
            finding.endAt = finding.startAt + (previous.endAt - previous.startAt)
            draft.notices.append(i.title + " 沿用原时长，请核对。")
        finding.startAt = finding.startAt or previous.startAt
        finding.endAt = finding.endAt or previous.endAt
    if not finding.startAt or not finding.endAt or finding.startAt >= finding.endAt:
        i.pendingTime = facts(finding, snapshot, reference, images)
        if not previous and time_point(i):
            return
        if not finding.startAt:
            draft.ambiguities.append(issue(i.id, "startAt", "请补充准确的开始时间。"))
        draft.ambiguities.append(
            issue(
                i.id,
                "endAt",
                "请补充有效的结束时间。",
                True,
                finding.startAt.isoformat() if finding.startAt else None,
            )
        )
        return
    if finding.endAt <= snapshot.now:
        draft.ambiguities.append(issue(i.id, "startAt", "此通知的安排已结束，请核对原始日期。"))
    block = Block(
        id=previous.id if previous else uid(),
        itemId=i.id,
        stepId=None,
        startAt=finding.startAt,
        endAt=finding.endAt,
        mobility="IMMUTABLE",
        source=previous.source if previous else "AI",
        status="ACTIVE",
        revision=previous.revision if previous else 1,
    )
    upsert(draft, "BLOCK", block, previous)
    i.pendingTime = None


def _normalize_finding(
    finding: Finding, snapshot: Snapshot, reference: datetime | None, images: bool
) -> list[str]:
    if finding.intent in ("MOVE_CLASS", "CANCEL_CLASS"):
        finding.kind = "COURSE"
    notes = normalize_time(finding, snapshot, reference, images)
    if finding.kind == "COURSE":
        term = term_for(snapshot)
        if finding.parity and (term or finding.weeks):
            finding.weeks = weeks(finding.weeks, finding.parity, term.weekCount if term else 0)
        if finding.startPeriod and not finding.endPeriod and finding.intent == "NEW":
            finding.endPeriod = finding.startPeriod
    return notes


def _handled_intent(draft: Draft, snapshot: Snapshot, finding: Finding, existing: Item | None) -> bool:
    if finding.intent != "NEW" and not existing:
        draft.ambiguities.append(
            issue(None, "originalTitle", "无法唯一定位「" + finding.title + "」，已跳过变更。", False)
        )
        return True
    if finding.intent == "CANCEL":
        if not re.search("取消|撤销|作废|不用|不再|不交|无需|撤回", finding.evidence):
            draft.notices.append("未找到明确取消依据，保留「" + finding.title + "」。")
            return True
        remove(draft, existing.id, snapshot)
        existing_rules = {r.id for r in snapshot.courseRules if r.itemId == existing.id}
        draft.operations = [
            o
            for o in draft.operations
            if not isinstance(o, UpsertCourseException) or o.value.ruleId not in existing_rules
        ]
        draft.operations.append(
            DeleteDraftObject(
                op="DELETE_OBJECT",
                targetType="ITEM",
                targetId=existing.id,
                expectedRevision=existing.revision,
            )
        )
        return True
    if existing and any(
        isinstance(o, DeleteDraftObject) and o.targetType == "ITEM" and o.targetId == existing.id
        for o in draft.operations
    ):
        draft.notices.append("「" + existing.title + "」已有取消请求，请核对后再调整。")
        return True
    if finding.intent in ("MOVE_CLASS", "CANCEL_CLASS"):
        if finding.intent == "CANCEL_CLASS" and not re.search(
            "停课|不上|取消|停上|暂停|停一次|无需上课|不用上课", finding.evidence
        ):
            draft.notices.append("未找到明确停课依据，保留「" + finding.title + "」。")
            return True
        changed_course(draft, finding, snapshot, existing)
        return True
    return False


def _already_offered(finding: Finding, near: Item | None, snapshot: Snapshot) -> bool:
    if (
        finding.kind != "COURSE"
        or finding.intent != "NEW"
        or not near
        or normalized(near.title) != normalized(finding.title)
    ):
        return False
    term = term_for(snapshot)
    return bool(
        term
        and any(
            r.itemId == near.id
            and r.semesterId == term.id
            and same_rule(r, finding.weekday, finding.startPeriod, finding.endPeriod, finding.weeks or [])
            and (not finding.location or r.location == finding.location)
            and (not finding.teacher or r.teacher == finding.teacher)
            for r in snapshot.courseRules
        )
    )


def _reuse_course(draft: Draft, snapshot: Snapshot, finding: Finding, similar: bool) -> Item | None:
    if finding.kind != "COURSE":
        return None
    title = normalized(finding.title)
    for item in values(draft, "ITEM"):
        if item.kind == "COURSE" and normalized(item.title) == title:
            if not item.description and finding.description:
                item.description = finding.description
            return item
    matches = [
        item
        for item in snapshot.items
        if item.kind == "COURSE"
        and item.status in ("PENDING", "IN_PROGRESS")
        and normalized(item.title) == title
    ]
    if len(matches) != 1 or similar:
        return None
    item = matches[0].model_copy(deep=True)
    if not item.description and finding.description:
        item.description = finding.description
    upsert(draft, "ITEM", item, matches[0])
    return item


def _update(draft: Draft, snapshot: Snapshot, finding: Finding, existing: Item) -> Item:
    item = next((i for i in values(draft, "ITEM") if i.id == existing.id), existing.model_copy(deep=True))
    for field in (
        "description",
        "location",
        "deadlineAt",
        "earliestStartAt",
        "executionWindows",
        "reminderMinutes",
        "importance",
    ):
        if getattr(finding, field) is not None:
            setattr(item, field, getattr(finding, field))
    if finding.originalTitle:
        item.title = finding.title
    if finding.minutes and item.kind in ("FLEXIBLE", "PROJECT"):
        steps = [
            x.model_copy(deep=True)
            for x in snapshot.steps
            if x.itemId == item.id and x.status != "CANCELLED"
        ]
        set_minutes(item, finding.minutes, steps)
        for x in steps:
            if x.status != "COMPLETED":
                upsert(draft, "STEP", x, x)
    upsert(draft, "ITEM", item, existing)
    return item


def _new_item(draft: Draft, snapshot: Snapshot, finding: Finding) -> Item:
    amount = duration(finding) if finding.kind in ("FLEXIBLE", "PROJECT") else None
    course_by_id = {x.id: x for x in snapshot.items + values(draft, "ITEM") if x.kind == "COURSE"}
    related = [
        x
        for x in course_by_id.values()
        if finding.relatedCourse and normalized(finding.relatedCourse) == normalized(x.title)
    ]
    item = Item(
        id=uid(),
        kind=finding.kind,
        title=finding.title,
        description=finding.description or "",
        status="PENDING",
        location=finding.location,
        relatedCourseId=related[0].id if len(related) == 1 and finding.kind != "COURSE" else None,
        deadlineAt=finding.deadlineAt,
        estimatedMinutes=amount,
        remainingMinutes=amount,
        priority=finding.importance if finding.importance is not None else 50,
        prioritySource="AUTO",
        importance=finding.importance if finding.importance is not None else 50,
        earliestStartAt=finding.earliestStartAt,
        executionWindows=merge_intervals(finding.executionWindows or []),
        reminderMinutes=finding.reminderMinutes,
        sessionPolicy=session(snapshot.preferences, finding.splittable, finding.maxSession),
        revision=1,
    )
    upsert(draft, "ITEM", item)
    return item


def _resolve_item(
    draft: Draft, snapshot: Snapshot, finding: Finding, existing: Item | None
) -> tuple[Item | None, bool]:
    near, score = closest(finding, snapshot)
    if _already_offered(finding, near, snapshot):
        draft.notices.append("已保留课表中相同的课次：" + near.title)
        return None, False
    if existing:
        return _update(draft, snapshot, finding, existing), False
    similar = near is not None and score >= 0.65
    reused = _reuse_course(draft, snapshot, finding, similar)
    item = reused or _new_item(draft, snapshot, finding)
    if near and score >= 0.65:
        message = "很可能与已有事项重复" if score >= 0.90 else "可能与已有事项重复"
        draft.ambiguities.append(
            issue(item.id, "duplicate", message + "「" + near.title + "」，请确认是否另存。")
        )
    return item, reused is not None


def _workload(
    draft: Draft,
    snapshot: Snapshot,
    finding: Finding,
    item: Item,
    existing: Item | None,
    explicit_windows: list[Interval],
    reference: datetime | None,
    images: bool,
) -> None:
    explicit_windows.extend(finding.executionWindows or [])
    for part in finding.steps:
        explicit_windows.extend(part.executionWindows)
    if finding.steps and not existing:
        set_steps(draft, item, finding.steps, snapshot, finding.minutes)
    if (
        not existing
        and item.estimatedMinutes
        and not finding.minutes
        and not any(p.minutes for p in finding.steps)
    ):
        draft.autoEstimateItemIds.append(item.id)
    if not item.estimatedMinutes:
        draft.ambiguities.append(issue(item.id, "estimatedMinutes", "请补充预计用时。"))
    if not existing:
        _set_pending_hint(item, facts(finding, snapshot, reference, images), finding, snapshot)


def _set_pending_hint(item: Item, hint: PendingTime, finding: Finding, snapshot: Snapshot) -> None:
    if not any(
        (
            finding.autoPlan,
            finding.deadlineAt,
            finding.earliestStartAt,
            finding.executionWindows,
            any(p.deadlineAt or p.earliestStartAt or p.executionWindows for p in finding.steps),
        )
    ):
        item.pendingTime = hint
    elif (
        finding.autoPlan
        and not item.executionWindows
        and not item.deadlineAt
        and not item.earliestStartAt
    ):
        window = pending_window(hint, zone(snapshot.preferences.timezone))
        if window:
            item.executionWindows = [window]


def _import_finding(
    draft: Draft,
    snapshot: Snapshot,
    finding: Finding,
    notes: list[str],
    reference: datetime | None,
    images: bool,
    explicit_windows: list[Interval],
) -> None:
    existing = unique_target(finding, snapshot) if finding.intent != "NEW" else None
    if _handled_intent(draft, snapshot, finding, existing):
        return
    item, allow_append_course = _resolve_item(draft, snapshot, finding, existing)
    if not item:
        return
    for note in notes:
        if "缺少" in note:
            draft.ambiguities.append(
                issue(item.id, "startAt" if finding.kind == "FIXED" else "deadlineAt", note)
            )
        else:
            draft.notices.append(note)
    for question in finding.questions:
        draft.ambiguities.append(issue(item.id, "review", question, existing is not None))
    if finding.kind == "FIXED":
        fixed(draft, item, finding, snapshot, reference, images)
    elif finding.kind == "COURSE":
        course(draft, item, finding, snapshot, existing, allow_append=allow_append_course)
    else:
        _workload(draft, snapshot, finding, item, existing, explicit_windows, reference, images)


def create_draft(found: Findings, s: Snapshot, reference: datetime | None, images: bool) -> Draft:
    snapshot = s
    draft = Draft(
        id=uid(),
        baseRevision=snapshot.revision,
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
    explicit_windows: list[Interval] = []
    for data in found.items:
        finding = data.model_copy(deep=True)
        finding.title = finding.title.strip()
        if not finding.title or not finding.evidence.strip():
            continue
        notes = _normalize_finding(finding, snapshot, reference, images)
        signature = (
            finding.model_dump_json(exclude_defaults=True, exclude={"evidence"})
            if finding.kind == "COURSE"
            else finding.model_dump_json(exclude_defaults=True)
        )
        if signature in seen:
            draft.notices.append("同一条通知已忽略重复识别：" + finding.title)
            continue
        seen.add(signature)
        _import_finding(draft, snapshot, finding, notes, reference, images, explicit_windows)
    patch_calendar(draft, snapshot, found.calendar)
    reconcile_courses(draft, snapshot)
    unlock_explicit_windows(draft, snapshot, explicit_windows)
    summarize(draft)
    return draft
