"""Apply a single revision to a parent, a step or a course operation."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime

from ..dto import Dependency, Draft, Item, SessionPolicy, Snapshot, Step
from ..scheduler.timebox import check
from .academic import sessions
from .course_edits import edit_course, edit_extra, remove_course
from .draft_ops import remove, set_minutes, set_steps, values
from .draft_time import (
    apply_item_time,
    normalize_edit_time,
    notice_input,
    recover_action_start,
    update_participation,
)
from .draft_windows import WindowChanges, merge_intervals
from .semantics import normalized
from .shapes import Edit, StepEdit
from .steps import apply_step_edits


def edit_policy(policy: SessionPolicy, edit: Edit, remaining: int | None = None):
    if edit.splittable is not None:
        policy.splittable = edit.splittable
    if edit.maxSession is not None:
        policy.maxMinutes = edit.maxSession
        policy.preferredMinutes = min(policy.preferredMinutes, policy.maxMinutes)
        policy.minMinutes = min(policy.minMinutes, policy.preferredMinutes)
    elif edit.splittable is False and remaining and remaining > policy.maxMinutes:
        policy.maxMinutes = min(1440, remaining)


def _fields(item: Item, target: Item | Step, edit: Edit, instruction: str) -> set[str]:
    fields = {field for field in edit.model_fields_set if getattr(edit, field) is not None}
    if edit.clear:
        check(
            re.search("清空|移除|去掉|取消|不需要|删|无|不要|不限|没有", instruction),
            "请明确说明需要清空的字段。",
        )
        for field in edit.clear:
            if field == "relatedCourse":
                item.relatedCourseId = None
            elif field != "teacher" and hasattr(target, field):
                setattr(
                    target,
                    field,
                    [] if field == "executionWindows" else "" if field == "description" else None,
                )
        fields.update(edit.clear)
    if edit.confirmDuplicate:
        check(
            re.search("另存|仍然添加|不是重复|不是同一|重复也|保留两|单独添|都保留", instruction),
            "请说明是否需要另存这条相似内容。",
        )
        fields.add("duplicate")
    # Do not allow incidental summarization or repetitive instructions to erase manual edits.
    if not re.search(r"命名|改名|名称|标题|叫做|名字|改叫", instruction) and not (
        edit.step and edit.title and edit.title in instruction
    ):
        fields.discard("title")
    if edit.minutes:
        fields.add("estimatedMinutes")
    return fields


def _dependencies(draft: Draft, item: Item, target: Item | Step, parts: list[Step], edit: Edit) -> None:
    if edit.after is not None:
        check(
            edit.step and all(k <= len(parts) and k != edit.step for k in edit.after),
            "请核对步骤编号和前置关系。",
        )
        draft.dependencies = [edge for edge in draft.dependencies if edge.successorId != target.id]
        draft.dependencies.extend(
            Dependency(predecessorId=parts[k - 1].id, successorId=target.id)
            for k in dict.fromkeys(edit.after)
        )
        if item.id not in draft.dependencyReplaceItemIds:
            draft.dependencyReplaceItemIds.append(item.id)


def _apply_work(
    item: Item,
    target: Item | Step,
    parts: list[Step],
    edit: Edit,
    fields: set[str],
    changes: WindowChanges,
) -> None:
    for field in ("title", "description", "deadlineAt", "earliestStartAt", "executionWindows"):
        if field in fields and getattr(edit, field) is not None:
            value = getattr(edit, field)
            if field == "executionWindows":
                changes.unlocked.extend(value)
                changes.edited.add(item.id)
                value = merge_intervals(value)
            setattr(target, field, value)
    if edit.minutes and item.kind in ("FLEXIBLE", "PROJECT"):
        set_minutes(target, edit.minutes, parts if not edit.step else None)
    edit_policy(
        target.sessionPolicy,
        edit,
        target.remainingMinutes if edit.step or not parts else None,
    )
    if edit.maxSession is not None:
        changes.explicit_max.add((item.id, target.id if edit.step and item.kind != "COURSE" else None))


def _apply_step_policy(item: Item, parts: list[Step], edit: Edit, changes: WindowChanges) -> None:
    if edit.maxSession is not None or edit.splittable is not None:
        for part in parts:
            if part.status != "COMPLETED":
                edit_policy(part.sessionPolicy, edit, part.remainingMinutes)
                if edit.maxSession is not None:
                    changes.explicit_max.add((item.id, part.id))


def _apply_parent(
    draft: Draft,
    snapshot: Snapshot,
    item: Item,
    parts: list[Step],
    edit: Edit,
    fields: set[str],
    instruction: str,
    changes: WindowChanges,
) -> list[Step]:
    for field in ("location", "importance", "reminderMinutes"):
        if field in fields and getattr(edit, field) is not None:
            if field == "location" and item.kind == "COURSE" and len(sessions(draft, item)) > 1:
                continue
            setattr(item, field, getattr(edit, field))
    if edit.importance is not None:
        item.priority, item.prioritySource = edit.importance, "USER"
    if edit.replaceSteps is not None:
        check(re.search(r"步骤|拆分|分解|拆解|子任务", instruction), "修改步骤需要明确要求。")
        set_steps(draft, item, edit.replaceSteps, snapshot, edit.minutes)
        parts = [x for x in values(draft, "STEP") if x.itemId == item.id]
    _apply_step_policy(item, parts, edit, changes)
    if item.kind == "COURSE" and edit_course(draft, item, snapshot, edit, instruction):
        fields.add("courseRule")
    return parts


def _remove(
    draft: Draft, snapshot: Snapshot, item: Item, original: list[Item], edit: Edit, instruction: str
) -> None:
    check(re.search(r"删|移除|不要|去掉|忽略|取消|去除|不用", instruction), "请明确需要移除的内容。")
    if item.kind == "COURSE":
        remove_course(draft, item, snapshot, edit, instruction)
    elif edit.step:
        apply_step_edits(
            draft, snapshot, original, [StepEdit(index=edit.index, action="REMOVE", step=edit.step)]
        )
    else:
        remove(draft, item.id, snapshot)


@dataclass
class ItemEditor:
    """Keep 1-based references stable even when an earlier edit removed an item."""

    previous: Draft
    draft: Draft
    snapshot: Snapshot
    original: list[Item]
    extras: list[tuple[str, object]]
    instruction: str
    published: datetime | None
    changes: WindowChanges

    def apply(self, edit: Edit) -> None:
        if edit.index > len(self.original):
            index = edit.index - len(self.original) - 1
            check(index < len(self.extras), "未找到指定的草稿事项。")
            kind, entry = self.extras[index]
            edit_extra(self.draft, self.snapshot, kind, entry, edit, self.instruction)
            return
        item = self.original[edit.index - 1]
        recover_action_start(self.previous, item, edit, self.instruction, self.snapshot)
        text, reference = notice_input(item, self.instruction, len(self.original))
        edit = normalize_edit_time(edit, item, text, self.original, self.snapshot, self.draft, reference)
        parts = [x for x in values(self.draft, "STEP") if x.itemId == item.id and x.status != "CANCELLED"]
        target = item
        if edit.step and item.kind != "COURSE":
            check(edit.step <= len(parts), "未找到指定步骤。")
            target = parts[edit.step - 1]
            check(target.status in ("PENDING", "IN_PROGRESS"), "已完成步骤不能通过 AI 改写。")
        if edit.remove:
            _remove(self.draft, self.snapshot, item, self.original, edit, self.instruction)
            return

        fields = _fields(item, target, edit, self.instruction)
        _dependencies(self.draft, item, target, parts, edit)
        if edit.relatedCourse and item.kind != "COURSE":
            choices = {
                i.id
                for i in self.snapshot.items + self.original
                if i.kind == "COURSE" and normalized(i.title) == normalized(edit.relatedCourse)
            }
            check(len(choices) == 1, "没有找到唯一对应的课程，请补充课程全名。")
            item.relatedCourseId = next(iter(choices))
        _apply_work(item, target, parts, edit, fields, self.changes)
        if target is item:
            parts = _apply_parent(
                self.draft, self.snapshot, item, parts, edit, fields, self.instruction, self.changes
            )
            apply_item_time(
                self.draft, self.snapshot, item, edit, bool(parts), self.published, self.changes
            )
        update_participation(item, edit, self.snapshot, reference)
        self.draft.ambiguities = [
            a for a in self.draft.ambiguities if not (a.targetId == item.id and a.field in fields)
        ]
        if parts:
            item.remainingMinutes = sum(v.remainingMinutes for v in parts if v.status != "COMPLETED")
            item.estimatedMinutes = sum(v.estimatedMinutes for v in parts)

    def apply_steps(self, edits: list[StepEdit]) -> None:
        if any(edit.action == "REMOVE" for edit in edits):
            check(
                re.search(r"删|移除|去掉|取消|省略|不要|不用|忽略|减掉|舍弃", self.instruction),
                "请明确需要移除的步骤。",
            )
        apply_step_edits(self.draft, self.snapshot, self.original, edits)
        for edit in edits:
            self.changes.record_step(self.draft, self.original[edit.index - 1], edit)
