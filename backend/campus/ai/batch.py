"""Expand a batch into ordinary edits before applying any mutations."""

from __future__ import annotations

import re

from ..dto import Draft, Item
from ..scheduler.timebox import check
from .academic import Session, sessions
from .shapes import BatchFields, CourseBatch, Edit, Refinement


def _missing(item: Item, field: str) -> bool:
    hint = item.pendingTime
    if field == "localDate":
        return hint is not None and hint.localDate is None
    if field == "endClock" or (field == "minutes" and item.kind == "FIXED"):
        return hint is not None and hint.endMinute is None and hint.minutes is None
    if field == "minutes":
        return (
            item.estimatedMinutes is None
            and item.remainingMinutes is None
            and not (hint and hint.minutes)
        )
    if field == "autoPlan":
        return True  # A command, not a stored field.
    return getattr(item, field) is None


def _item_edits(items: list[Item], batch: BatchFields, instruction: str) -> list[Edit]:
    check(
        len(items) == 1 or re.search("都|全部|所有|统一|每|批量|一起|缺|没|空白|一律|这些", instruction),
        "请明确要一起调整的范围。",
    )
    fields = batch.model_dump(exclude={"scope", "onlyMissing"}, exclude_none=True)
    edits = []
    for index, item in enumerate(items, 1):
        task = item.kind in ("FLEXIBLE", "PROJECT")
        if batch.scope == "TASKS" and not task or batch.scope == "EVENTS" and item.kind != "FIXED":
            continue
        supported = {"location", "reminderMinutes"}
        if task:
            supported.update(("minutes", "deadlineAt", "autoPlan"))
        if item.kind == "FIXED":
            supported.update(("minutes", "localDate", "endClock"))
        changes = {
            key: value
            for key, value in fields.items()
            if key in supported and (not batch.onlyMissing or _missing(item, key))
        }
        if changes:
            edits.append(Edit(index=index, **changes))
    return edits


def _course_missing(item: Item, row: Session, field: str) -> bool:
    if field == "reminderMinutes":
        # Zero is an on-time reminder, -1 permanently disables it.
        return item.reminderMinutes is None
    if field in ("weeks", "parity"):
        return not row.weeks and not getattr(row, "parity", None)
    return not getattr(row, field)


def _course_edits(draft: Draft, items: list[Item], batch: CourseBatch, instruction: str) -> list[Edit]:
    check(
        re.search("都|全部|所有|全体|每门|统一|整张|每一|各门|全校|缺|没填|空白|没写", instruction),
        "请明确哪些课程需要一起调整。",
    )
    fields = batch.model_dump(exclude={"onlyMissing"}, exclude_none=True)
    edits = []
    for index, item in enumerate(items, 1):
        if item.kind != "COURSE":
            continue
        for slot, row in enumerate(sessions(draft, item), 1):
            changes = {
                key: value
                for key, value in fields.items()
                if not batch.onlyMissing or _course_missing(item, row, key)
            }
            if changes:
                edits.append(Edit(index=index, slot=slot, **changes))
    return edits


def expand_edits(draft: Draft, items: list[Item], patch: Refinement, instruction: str) -> list[Edit]:
    edits = list(patch.edits)
    if patch.batch:
        edits.extend(_item_edits(items, patch.batch, instruction))
    if patch.allCourses:
        edits.extend(_course_edits(draft, items, patch.allCourses, instruction))
    return edits
