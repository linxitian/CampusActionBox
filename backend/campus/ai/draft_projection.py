"""Project a draft onto a snapshot and expose the same item order to the model."""

from __future__ import annotations

from datetime import timedelta

from ..boundary import stale
from ..dto import (
    DeleteDraftObject,
    Draft,
    Item,
    PlanRequest,
    Snapshot,
    UpsertCourseException,
    UpsertCourseRule,
)
from ..scheduler.problem import restore_deadline_locks
from ..scheduler.timebox import check
from .academic import bind_existing, overlay_calendar, sessions
from .draft_ops import GROUP, values
from .partial import time_point


def _apply_operations(result: Snapshot, d: Draft) -> None:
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
                    and b.endAt > result.now
                    and (b.mobility != "MOVABLE" or b.startAt < result.now)
                    for b in result.blocks
                ),
                "已完成、开始或锁定的步骤不能被删除。",
            )
            result.blocks = [b for b in result.blocks if b.stepId != ident]


def _release_parent_blocks(s: Snapshot, d: Draft, result: Snapshot) -> None:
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


def _reconcile_rules(result: Snapshot, d: Draft) -> None:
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


def _replace_dependencies(result: Snapshot, d: Draft) -> None:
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


def overlay(s: Snapshot, d: Draft) -> Snapshot:
    if d.baseRevision != s.revision:
        raise stale()
    result = s.model_copy(deep=True)
    overlay_calendar(result, d)
    if d.temporaryPreferences:
        result.preferences = d.temporaryPreferences.model_copy(deep=True)
    _apply_operations(result, d)
    _release_parent_blocks(s, d, result)
    _reconcile_rules(result, d)
    _replace_dependencies(result, d)
    restore_deadline_locks(s, result)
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


def extra_entries(d: Draft) -> list[tuple[str, object]]:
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


def _add_sessions(brief: dict, d: Draft, i: Item) -> None:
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


def _add_timing(brief: dict, d: Draft, i: Item) -> None:
    issues = [q for q in d.ambiguities if q.targetId == i.id]
    if issues:
        brief["toCheck"] = [dict(field=q.field, message=q.message) for q in issues[:5]]
    point = time_point(i)
    if point:
        brief["timePoint"] = point.isoformat(timespec="minutes")
    elif i.pendingTime:
        brief["timeUnspecified"] = True
        brief["pendingTime"] = i.pendingTime.model_dump(mode="json", exclude_none=True)
    for q in issues:
        if q.field == "endAt" and q.proposedValue:
            brief["startAt"] = q.proposedValue
    for b in values(d, "BLOCK"):
        if b.itemId == i.id:
            brief.update(b.model_dump(mode="json", include={"startAt", "endAt"}))


def _item_context(d: Draft, s: Snapshot | None, i: Item, index: int) -> dict:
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
            (x.title for x in values(d, "ITEM") + (s.items if s else []) if x.id == i.relatedCourseId),
            "",
        )
    _add_sessions(brief, d, i)
    _add_timing(brief, d, i)
    return brief


def refine_context(d: Draft, s: Snapshot | None = None) -> list[dict]:
    out = [_item_context(d, s, item, index) for index, item in enumerate(values(d, "ITEM"), 1)]
    by_item = {i.id: i for i in s.items} if s else {}
    by_rule = {r.id: r for r in s.courseRules} if s else {}
    for index, (kind, entry) in enumerate(extra_entries(d), len(out) + 1):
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
