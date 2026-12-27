"""The device and server share expected outcomes, not just JSON shapes."""

from datetime import datetime

import pytest

from campus.ai.drafts import initial_request, refine, values
from campus.ai.partial import text_hint
from campus.ai.shapes import Edit, Finding, Refinement
from campus.dto import Draft, UpsertItem
from campus.scheduler.problem import Problem
from campus.scheduler.solver import solve
from campus.scheduler.validate import validate_result
from conftest import fixture
from test_partial import empty, preview
from test_solver import request


@pytest.mark.parametrize("case", fixture("behavior-cases")["notice"]["cases"])
def test_notice_uses_publication_day(case):
    published = datetime.fromisoformat(fixture("behavior-cases")["notice"]["published"])
    hint, deadline = text_hint(case["text"], published.date())
    assert hint.localDate.isoformat() == case["day"]
    assert hint.startMinute == case["minute"]
    assert deadline == case["deadline"]


@pytest.mark.parametrize("case", fixture("behavior-cases")["lock"]["cases"], ids=lambda c: c["name"])
@pytest.mark.parametrize("fallback", [True, False])
def test_lock_after_deadline_change(case, fallback):
    data = fixture("behavior-cases")["lock"]["request"]
    snap = data["snapshot"]
    snap["items"][0]["deadlineAt"] = case.get("itemDue")
    snap["steps"][0]["deadlineAt"] = case.get("stepDue")
    req = request(data)
    result = solve(req, force_fallback=fallback)
    assert not result.operations
    assert result.solverStatus in ("OPTIMAL", "FEASIBLE", "FALLBACK")
    assert [(r.remainingMinutes, r.reason) for r in result.unscheduled] == (
        [(case["missing"], "LOCK_CONFLICT")] if case["missing"] else []
    )
    validate_result(Problem(req), result)
    assert req.snapshot.blocks[0].status == "ACTIVE"


@pytest.mark.parametrize("case", fixture("behavior-cases")["notice"]["cases"])
@pytest.mark.parametrize("origin", ["通知发布时间", "原文记录时间"])
def test_replanning_raw_notice_keeps_its_anchor_when_model_only_says_auto_plan(plan, case, origin):
    notice = fixture("behavior-cases")["notice"]
    s = empty(plan)
    s.now = datetime.fromisoformat(notice["imported"])
    initial = preview(s, [Finding(kind="FLEXIBLE", title="待办", evidence="待办")])
    values(initial, "ITEM")[0].title = case["text"]
    stamp = datetime.fromisoformat(notice["published"]).strftime("%Y-%m-%d %H:%M")
    instruction = f"结合原文中的日期、时间段、截止时间等信息补全第 1 项并自动规划（{origin}：{stamp}）：{case['text']}"
    revised = refine(initial, s, Refinement(edits=[Edit(index=1, autoPlan=True)]), instruction)
    [item] = values(revised, "ITEM")
    if case["deadline"]:
        assert item.kind == "FLEXIBLE" and item.pendingTime is None
        assert item.deadlineAt.date().isoformat() == case["day"]
        assert item.deadlineAt.hour * 60 + item.deadlineAt.minute == case["minute"]
    else:
        assert item.kind == "FIXED" and item.deadlineAt is None
        assert item.pendingTime.localDate.isoformat() == case["day"]
        assert item.pendingTime.startMinute == case["minute"]


@pytest.mark.parametrize("conflict", [False, True])
def test_extending_deadline_rechecks_lock_before_draft_solve(conflict):
    s = request(fixture("behavior-cases")["lock"]["request"]).snapshot
    [item] = s.items
    [block] = s.blocks
    block.status = "BLOCKED"
    item.deadlineAt = datetime.fromisoformat("2026-11-30T09:30:00+08:00")
    if conflict:
        event = item.model_copy(update={"id": "meeting", "kind": "FIXED", "deadlineAt": None})
        s.items.append(event)
        s.blocks.append(
            block.model_copy(
                update={
                    "id": "busy",
                    "itemId": event.id,
                    "stepId": None,
                    "mobility": "IMMUTABLE",
                    "status": "ACTIVE",
                }
            )
        )
    changed = item.model_copy(update={"deadlineAt": s.horizonEnd})
    draft = Draft(
        id="d",
        baseRevision=s.revision,
        draftRevision=1,
        plan=None,
        summary="改截止",
        operations=[UpsertItem(op="UPSERT_ITEM", value=changed, expectedRevision=item.revision)],
        ambiguities=[],
        dependencies=[],
        dependencyReplaceItemIds=[],
    )
    req = initial_request(s, draft, "preview")
    assert block.status == "BLOCKED"
    assert req.snapshot.blocks[0].status == ("BLOCKED" if conflict else "ACTIVE")
    result = solve(req)
    assert not result.unscheduled
    assert len(result.operations) == int(conflict)
    validate_result(Problem(req), result)
