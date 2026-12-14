"""Apply a user's ordered step edits to a copy. The model only supplies 1-based positions."""

from __future__ import annotations

from ..dto import (
    DeleteDraftObject,
    Dependency,
    Draft,
    Item,
    Snapshot,
    Step,
    UpsertItem,
    UpsertStep,
)
from ..scheduler.ordering import estimate, topology
from ..scheduler.timebox import check
from .semantics import uid
from .shapes import StepEdit, StepPiece


def _duration(piece: StepPiece | StepEdit, default: int) -> int:
    if piece.minutes:
        return piece.minutes
    if piece.estimate:
        e = piece.estimate
        return estimate(e.o, e.m, e.p)[0]
    return max(1, default)


def _new(i: Item, x: StepPiece | StepEdit, default: int, template: Step | None = None) -> Step:
    title = (x.title or "").strip()
    check(title, "请说明新增步骤要做什么。")
    n = _duration(x, default)
    if template:
        value = template.model_copy(deep=True)
        value.id, value.revision, value.status = uid(), 1, "PENDING"
        value.title, value.description = title, x.description or ""
        value.estimatedMinutes = value.remainingMinutes = n
        return value
    return Step(
        id=uid(),
        itemId=i.id,
        title=title,
        description=x.description or "",
        status="PENDING",
        estimatedMinutes=n,
        remainingMinutes=n,
        sessionPolicy=i.sessionPolicy.model_copy(deep=True),
        deadlineAt=None,
        revision=1,
    )


def _edit(step: Step, change: StepEdit):
    if change.title:
        check(change.title.strip(), "步骤名称不能为空。")
        step.title = change.title.strip()
    if change.minutes or change.estimate:
        used = max(0, step.estimatedMinutes - step.remainingMinutes)
        n = _duration(change, step.estimatedMinutes)
        check(n > used, "新预计用时不能少于已记录的用时。")
        step.estimatedMinutes, step.remainingMinutes = n, n - used
    for key in ("description", "deadlineAt", "earliestStartAt", "executionWindows"):
        value = getattr(change, key)
        if value is not None:
            setattr(step, key, value)
    if change.splittable is not None:
        step.sessionPolicy.splittable = change.splittable
    if change.maxSession:
        policy = step.sessionPolicy
        policy.maxMinutes = change.maxSession
        policy.preferredMinutes = min(policy.preferredMinutes, change.maxSession)
        policy.minMinutes = min(policy.minMinutes, policy.preferredMinutes)
    elif change.splittable is False and step.remainingMinutes > step.sessionPolicy.maxMinutes:
        step.sessionPolicy.maxMinutes = min(1440, step.remainingMinutes)


def _mutable(s: Snapshot, step: Step, structural: bool):
    check(step.status in ("PENDING", "IN_PROGRESS"), "已完成的步骤会保留，请选择未完成的步骤。")
    if structural:
        check(
            step.status == "PENDING" and step.estimatedMinutes == step.remainingMinutes,
            "已有实际进度的步骤不可删除、拆分或合并。",
        )
        check(
            not any(
                b.stepId == step.id
                and b.status in ("ACTIVE", "BLOCKED")
                and b.endAt > s.now
                and (b.mobility != "MOVABLE" or b.startAt < s.now)
                for b in s.blocks
            ),
            "这个步骤有已开始或锁定的时段，请先处理该时段。",
        )


def _change(d: Draft, s: Snapshot, i: Item, change: StepEdit):
    check(i.kind in ("PROJECT", "FLEXIBLE"), "请指定需要修改步骤的任务。")
    operations = [op for op in d.operations if isinstance(op, UpsertStep) and op.value.itemId == i.id]
    parts = [op.value for op in operations]
    prior = {op.value.id: op for op in operations}
    local = set(prior)
    external = [e for e in d.dependencies if e.predecessorId not in local and e.successorId not in local]
    edges = {(e.predecessorId, e.successorId) for e in d.dependencies if e.predecessorId in local}
    act = change.action
    if act == "ADD":
        pos = (change.position or len(parts) + 1) - 1
        check(0 <= pos <= len(parts), "新增步骤的位置超出了现有列表。")
        current = _new(i, change, min(i.sessionPolicy.preferredMinutes, 30))
        _edit(current, change)
        if pos and pos < len(parts) and (parts[pos - 1].id, parts[pos].id) in edges:
            before, after = parts[pos - 1].id, parts[pos].id
            edges.remove((before, after))
            edges.update([(before, current.id), (current.id, after)])
        parts.insert(pos, current)
    else:
        check(change.step and change.step <= len(parts), "没有找到这个步骤，请确认步骤名称或序号。")
        index = change.step - 1
        current = parts[index]
        _mutable(s, current, act in ("REMOVE", "SPLIT", "MERGE"))
        if act == "UPDATE":
            _edit(current, change)
        elif act == "DEPEND":
            check(change.after is not None, "请说明前置步骤，或明确移除前置。")
        elif act == "MOVE":
            check(change.position and change.position <= len(parts), "请指定步骤移动后的位置。")
            parts.insert(change.position - 1, parts.pop(index))
        elif act == "REMOVE":
            parents = {a for a, b in edges if b == current.id}
            children = {b for a, b in edges if a == current.id}
            edges = {(a, b) for a, b in edges if current.id not in (a, b)}
            edges.update((a, b) for a in parents for b in children)
            parts.pop(index)
        elif act == "SPLIT":
            check(len(change.pieces) >= 2, "请描述拆分后至少两个步骤。")
            check(current.remainingMinutes == current.estimatedMinutes, "已有实际进度的步骤不拆分。")
            known = sum(_duration(x, 1) for x in change.pieces if x.minutes or x.estimate)
            missing = sum(not x.minutes and not x.estimate for x in change.pieces)
            left = max(missing, (change.minutes or current.estimatedMinutes) - known)
            children = []
            for value in change.pieces:
                n = left // max(1, missing)
                child = _new(i, value, n, current)
                if not value.minutes and not value.estimate:
                    left -= n
                    missing -= 1
                children.append(child)
            # Retain the first step's identity and original incoming constraints.
            first = children[0]
            current.title = first.title
            current.description = first.description or current.description
            current.estimatedMinutes = current.remainingMinutes = first.estimatedMinutes
            children[0] = current
            edges = {(children[-1].id if a == current.id else a, b) for a, b in edges}
            edges.update((a.id, b.id) for a, b in zip(children, children[1:]))
            parts[index : index + 1] = children
        elif act == "MERGE":
            check(
                change.through and change.step < change.through <= len(parts), "请选择要合并的连续步骤。"
            )
            selected = parts[index : change.through]
            for step in selected:
                _mutable(s, step, True)
                check(
                    (step.executionWindows or []) == (current.executionWindows or []),
                    "这些步骤的可用时间不同，请先统一时间窗口。",
                )
            keys = {step.id for step in selected}
            edges = {
                (current.id if a in keys else a, current.id if b in keys else b)
                for a, b in edges
                if a not in keys or b not in keys
            }
            current.estimatedMinutes = sum(x.estimatedMinutes for x in selected)
            current.remainingMinutes = sum(x.remainingMinutes for x in selected)
            current.title = (change.title or "、".join(x.title for x in selected))[:256]
            current.description = "\n".join(x.description for x in selected if x.description)[:10000]
            current.deadlineAt = min((x.deadlineAt for x in selected if x.deadlineAt), default=None)
            current.earliestStartAt = max(
                (x.earliestStartAt for x in selected if x.earliestStartAt), default=None
            )
            parts[index : change.through] = [current]
            _edit(current, change)
    if change.after is not None and act != "REMOVE":
        check(all(1 <= k <= len(parts) for k in change.after), "前置步骤不存在。")
        edges = {(a, b) for a, b in edges if b != current.id}
        edges.update((parts[k - 1].id, current.id) for k in change.after)
    check(len(parts) <= 99, "单个任务最多保留 99 个可编辑步骤。")
    valid = {step.id for step in parts}
    topology([x.id for x in parts], sorted(edges))
    # Original revisions travel with surviving steps. A removed saved step gets
    # an explicit operation so mobile can retire its future movable sessions.
    d.operations = [
        op for op in d.operations if not (isinstance(op, UpsertStep) and op.value.itemId == i.id)
    ]
    for key, op in prior.items():
        if key not in valid and op.expectedRevision is not None:
            d.operations.append(
                DeleteDraftObject(
                    op="DELETE_OBJECT",
                    targetType="STEP",
                    targetId=key,
                    expectedRevision=op.expectedRevision,
                )
            )
    for step in parts:
        d.operations.append(
            prior.get(step.id) or UpsertStep(op="UPSERT_STEP", value=step, expectedRevision=None)
        )
    d.dependencies = external + [Dependency(predecessorId=a, successorId=b) for a, b in sorted(edges)]
    if i.id not in d.dependencyReplaceItemIds:
        d.dependencyReplaceItemIds.append(i.id)
    if parts:
        i.estimatedMinutes = sum(x.estimatedMinutes for x in parts)
        i.remainingMinutes = sum(x.remainingMinutes for x in parts if x.status != "COMPLETED")


def apply_step_edits(d: Draft, s: Snapshot, items: list[Item], edits: list[StepEdit]):
    for change in edits:
        check(change.index <= len(items), "没有找到要编辑步骤的任务。")
        item = items[change.index - 1]
        check(
            any(isinstance(op, UpsertItem) and op.value.id == item.id for op in d.operations),
            "任务已移除，无法继续调整步骤。",
        )
        _change(d, s, item, change)
