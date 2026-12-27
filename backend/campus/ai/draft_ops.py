"""Versioned operations and workload updates shared by import and revision."""

from __future__ import annotations

from ..dto import (
    DeleteDraftObject,
    Draft,
    Item,
    Snapshot,
    Step,
    UpsertBlock,
    UpsertCourseException,
    UpsertCourseRule,
    UpsertItem,
    UpsertStep,
)
from ..scheduler.ordering import topology
from ..scheduler.timebox import check
from .semantics import allocate, breakdown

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


def validate_dependencies(draft: Draft, snapshot: Snapshot) -> None:
    # Validate even if an untimed or ambiguous proposal will skip the solver.
    owners = {x.id: x.itemId for x in snapshot.steps + values(draft, "STEP") if x.status != "CANCELLED"}
    for op in draft.operations:
        if isinstance(op, DeleteDraftObject) and op.targetType == "STEP":
            owners.pop(op.targetId, None)
    check(
        all(owners.get(e.predecessorId) == owners.get(e.successorId) for e in draft.dependencies),
        "前置步骤不属于同一任务。",
    )
    topology(owners, ((e.predecessorId, e.successorId) for e in draft.dependencies))
