"""Public draft API and the ordered phases of one conversational revision."""

from __future__ import annotations

import re

from ..boundary import stale
from ..dto import Draft, Item, Snapshot
from ..scheduler.timebox import check
from .academic import patch_calendar, reconcile_courses
from .batch import expand_edits
from .draft_import import create_draft
from .draft_ops import set_steps, summarize, validate_dependencies, values
from .draft_projection import extra_entries, initial_request, overlay, refine_context
from .draft_windows import WindowChanges, temporary_rules
from .item_edits import ItemEditor
from .partial import allow_partial
from .semantics import issue
from .shapes import Edit, Findings, Refinement
from .time_evidence import duration_only

__all__ = [
    "create_draft",
    "refine",
    "refine_context",
    "initial_request",
    "overlay",
    "set_steps",
    "summarize",
    "values",
]


def _scope_patch(patch: Refinement, original: list[Item], instruction: str) -> Refinement:
    # A new appointment already blocks the solver. A second mask on an existing
    # task (or preference) would continue blocking the slot after it is removed.
    only_appointment = (
        patch.additions
        and all(f.kind == "FIXED" for f in patch.additions)
        and re.search(r"避开|避让|其余不变|其他不变|自动重排", instruction)
        and not re.search(
            r"改|移到|调整为|延长|缩短|作息|保护|休息|每周|每天|另留|预留|第.+[项步]|取消|删除",
            instruction,
        )
        and not any(i.title in instruction for i in original)
        and not patch.stepEdits
        and all(
            edit.model_fields_set.issubset(
                {
                    "index",
                    "evidence",
                    "executionWindows",
                    "earliestStartAt",
                    "autoPlan",
                    "localDate",
                    "startAt",
                    "endAt",
                    "startClock",
                    "endClock",
                }
            )
            for edit in patch.edits
        )
    )
    if only_appointment:
        patch = patch.model_copy(update={"temporary": None, "edits": []})
    elif (
        patch.temporary
        and duration_only(instruction)
        and any(e.minutes for e in [*patch.edits, *patch.stepEdits])
    ):
        patch = patch.model_copy(update={"temporary": None})
    return patch


def _add_items(
    draft: Draft, snapshot: Snapshot, patch: Refinement, empty: bool, instruction: str
) -> None:
    if not patch.additions:
        return
    check(
        empty or re.search("补|增加|新增|加上|添加|漏|再来|还有|新建|另有|再安排", instruction),
        "请明确说明要增加的事项。",
    )
    check(all(f.intent == "NEW" for f in patch.additions), "只能补充新事项。")
    extra = create_draft(Findings(items=patch.additions), snapshot, snapshot.now, False)
    draft.operations.extend(extra.operations)
    draft.dependencies.extend(extra.dependencies)
    draft.dependencyReplaceItemIds.extend(extra.dependencyReplaceItemIds)
    draft.ambiguities.extend(extra.ambiguities)
    draft.notices = (draft.notices or []) + (extra.notices or [])
    draft.autoEstimateItemIds = (draft.autoEstimateItemIds or []) + (extra.autoEstimateItemIds or [])


def _finalize(draft: Draft, snapshot: Snapshot, patch: Refinement, edits: list[Edit]) -> None:
    allow_partial(draft, snapshot, patch.publishedAt)
    draft.ambiguities.extend(issue(None, "instruction", q, False) for q in patch.questions)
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
        draft.ambiguities.append(issue(None, "instruction", "没有识别到需要修改的字段。", False))
    validate_dependencies(draft, snapshot)
    summarize(draft)


def refine(previous: Draft, s: Snapshot, patch: Refinement, instruction: str) -> Draft:
    snapshot = s
    if previous.baseRevision != snapshot.revision:
        raise stale()
    draft = previous.model_copy(deep=True)
    if draft.replyOnly:
        draft.replyOnly = False
    draft.draftRevision += 1
    draft.plan = None
    draft.planDeferred = False
    draft.ambiguities = [q for q in draft.ambiguities if q.field != "instruction"]
    original = values(draft, "ITEM")
    extras = extra_entries(draft)
    patch = _scope_patch(patch, original, instruction)
    added_rules = temporary_rules(draft, snapshot, patch, instruction)
    changes = WindowChanges()
    edits = expand_edits(draft, original, patch, instruction)
    editor = ItemEditor(
        previous, draft, snapshot, original, extras, instruction, patch.publishedAt, changes
    )
    for edit in edits:
        editor.apply(edit)
    editor.apply_steps(patch.stepEdits)
    _add_items(draft, snapshot, patch, not original and not extras, instruction)

    patch_calendar(draft, snapshot, patch.calendar)
    reconcile_courses(draft, snapshot)
    changes.apply(draft, snapshot, previous, instruction, added_rules)
    _finalize(draft, snapshot, patch, edits)
    return draft
