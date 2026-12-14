import json
from datetime import datetime

import pytest

from campus.ai.drafts import create_draft, refine, values, initial_request, overlay
from campus.ai.shapes import Finding, Findings, Part, Three, Refinement, PreferencePatch
from campus.boundary import Failure, validator
from campus.dto import Snapshot, Block
from campus.scheduler.solver import solve
from campus.scheduler.problem import Problem
from campus.scheduler.validate import validate_result
from campus.scheduler.advisor import Advice


def base(plan):
    s = Snapshot.model_validate_json(json.dumps(plan["snapshot"]))
    s.blocks = []
    s.items = []
    s.courseRules = []
    s.semesters = []
    parts = [
        Part(title=title, minutes=n, estimate=Three(o=n, m=n, p=n), after=[j] if j else [])
        for j, (title, n) in enumerate([("找资料", 30), ("写正文", 50), ("校对", 15)])
    ]
    d = create_draft(
        Findings(
            items=[
                Finding(
                    kind="PROJECT",
                    title="报告",
                    evidence="完成报告",
                    steps=parts,
                    deadlineAt=s.horizonEnd,
                )
            ]
        ),
        s,
        None,
        False,
    )
    return d, s


def change(d, s, rows, command="修改步骤"):
    return refine(d, s, Refinement.model_validate_json(json.dumps({"stepEdits": rows})), command)


def test_precise_step_operations_keep_ids_duration_dag_and_validate_result(plan):
    d, s = base(plan)
    old = [x.id for x in values(d, "STEP")]
    v = change(
        d, s, [dict(index=1, action="SPLIT", step=2, pieces=[dict(title="分析"), dict(title="结论")])]
    )
    x = values(v, "STEP")
    assert [p.id for p in (x[0], x[1], x[3])] == old
    assert sum(p.estimatedMinutes for p in x) == 95
    assert {(e.predecessorId, e.successorId) for e in v.dependencies} == {
        (a.id, b.id) for a, b in zip(x, x[1:])
    }
    changed = change(
        v,
        s,
        [
            dict(index=1, action="UPDATE", step=3, minutes=35, title="撰写结论"),
            dict(index=1, action="ADD", position=5, title="提交", minutes=5, after=[4]),
        ],
    )
    assert values(changed, "ITEM")[0].remainingMinutes == 110
    m = change(changed, s, [dict(index=1, action="MERGE", step=2, through=3, title="正文")])
    assert [p.estimatedMinutes for p in values(m, "STEP")] == [30, 60, 15, 5]
    assert len(m.dependencies) == 3
    left = change(m, s, [dict(index=1, action="REMOVE", step=2)], "删去第二步")
    assert {e.successorId for e in left.dependencies if e.predecessorId == old[0]} == {old[2]}
    moved = change(
        left,
        s,
        [
            dict(index=1, action="MOVE", step=3, position=1),
            dict(index=1, action="DEPEND", step=1, after=[]),
        ],
    )
    assert [v.title for v in values(moved, "STEP")] == ["提交", "找资料", "校对"]
    req = initial_request(s, moved, "new")
    r = solve(req)
    validate_result(Problem(req), r)
    assert not r.unscheduled
    assert [p.title for p in values(d, "STEP")] == ["找资料", "写正文", "校对"]
    assert values(d, "ITEM")[0].estimatedMinutes == 95


def test_step_cycles_bad_scope_and_locked_or_finished_rejected_without_mutation(plan):
    d, s = base(plan)
    for row in [
        dict(index=2, step=1, action="UPDATE", minutes=10),
        dict(index=1, step=1, action="DEPEND", after=[3]),
        dict(index=1, step=2, action="DEPEND", after=[2]),
        dict(index=1, step=1, action="MERGE", through=4),
        dict(index=1, step=1, action="REMOVE"),
    ]:
        with pytest.raises(Failure):
            change(d, s, [row])
    x = values(d, "STEP")[0]
    s.blocks.append(
        Block(
            id="reserved",
            stepId=x.id,
            itemId=x.itemId,
            startAt=datetime.fromisoformat("2026-11-30T10:00+08:00"),
            endAt=datetime.fromisoformat("2026-11-30T10:30+08:00"),
            status="ACTIVE",
            mobility="LOCKED",
            source="USER",
            revision=1,
        )
    )
    with pytest.raises(Failure):
        change(d, s, [dict(index=1, step=1, action="REMOVE")], "删除第一步")
    x.status = "COMPLETED"
    with pytest.raises(Failure):
        change(d, s, [dict(index=1, step=1, action="UPDATE", title="篡改")])
    assert len(values(d, "STEP")) == 3


def test_saved_step_removal_carries_revision_and_excludes_its_old_sessions(plan):
    d, s = base(plan)
    saved = overlay(s, d)
    for op in d.operations:
        op.expectedRevision = op.value.revision
    x = values(d, "STEP")[1]
    saved.blocks.append(
        Block(
            id="slot",
            stepId=x.id,
            itemId=x.itemId,
            startAt=datetime.fromisoformat("2026-11-30T11:00+08:00"),
            endAt=datetime.fromisoformat("2026-11-30T11:50+08:00"),
            status="ACTIVE",
            mobility="MOVABLE",
            source="AI",
            revision=1,
        )
    )
    revised = change(d, saved, [dict(index=1, step=2, action="REMOVE")], "删除第二步")
    op = next(o for o in revised.operations if o.op == "DELETE_OBJECT")
    assert op.targetId == x.id and op.expectedRevision == 1 and op.targetType == "STEP"
    assert not overlay(saved, revised).blocks and len(saved.blocks) == 1
    skipped = refine(
        revised,
        saved,
        Refinement.model_validate({"edits": [{"index": 1, "remove": True}]}),
        "移除预览中这项任务",
    )
    assert not skipped.operations and not skipped.dependencies
    assert overlay(saved, skipped) == saved


def test_followup_chat_context_is_bounded_and_scoped(client, monkeypatch, plan):
    d, s = base(plan)
    calls = []

    async def ask(cls, prompt, payload):
        calls.append(payload)
        if cls is Refinement:
            return (
                Refinement.model_validate(
                    {"stepEdits": [{"index": 1, "action": "UPDATE", "step": 2, "minutes": 40}]}
                )
                if len(calls) == 1
                else Refinement(reply="已根据前置关系保留顺序。")
            )
        if cls is PreferencePatch:
            return PreferencePatch(breakMinutes=20)
        raise AssertionError(cls)

    monkeypatch.setattr(client.app.state.model, "ask", ask)
    wire = s.model_dump(mode="json", exclude_unset=True)
    d.conversation = []
    body = d.model_dump(mode="json", exclude_unset=True)
    for k in range(14):
        prior = body
        response = client.post(
            "/api/v1/ai/draft/refine",
            json=dict(
                requestId="r" + str(k),
                snapshot=wire,
                draft=body,
                instruction="第二步改为40分钟" if k == 0 else "刚才第" + str(k) + "次为什么这么排",
            ),
        )
        assert response.status_code == 200
        body = response.json()
        validator("Draft").validate(body)
        if k:
            assert body["replyOnly"] is True
            assert body["operations"] == prior["operations"] and body["plan"] == prior["plan"]
        else:
            assert not body.get("replyOnly")
    assert len(body["conversation"]) == 12 and len(calls[-1]["history"]) == 8
    assert "40分钟" in calls[1]["history"][0]["user"]
    assert calls[1]["items"][0]["steps"][1]["minutes"] == 40
    assert calls[1]["previewSlots"] and calls[1]["items"][0]["steps"][2]["after"] == [2]
    assert not calls[0]["history"] and not any(x.id in json.dumps(calls) for x in values(d, "ITEM"))
    pref = s.preferences.model_dump(mode="json", exclude_unset=True)
    proposed = None
    for k in range(2):
        msg = {"requestId": "p", "current": pref, "text": "把间隔改为二十分钟"}
        if proposed is not None:
            msg.update(conversation=proposed["conversation"], current=proposed["proposed"])
        proposed = client.post("/api/v1/ai/preferences/parse", json=msg).json()
        validator("PreferenceResult").validate(proposed)
    assert calls[-2]["history"] == [] and len(calls[-1]["history"]) == 1
    assert calls[-1]["current"]["breakMinutes"] == 20 and not "报告" in json.dumps(
        calls[-1], ensure_ascii=False
    )


def test_manual_whole_plan_uses_the_same_limited_advice(client, monkeypatch, plan):
    observed = []

    async def ask(cls, prompt, payload):
        observed.append(payload)
        assert cls is Advice
        return Advice.model_validate({"focus": [{"index": 1, "weight": 7}], "reason": "DEADLINE"})

    monkeypatch.setattr(client.app.state.model, "enabled", lambda: True)
    monkeypatch.setattr(client.app.state.model, "ask", ask)
    plan["reason"] = "MANUAL"
    body = client.post("/api/v1/schedule/plan", json=plan).json()
    assert body["replanMode"] == "ASSISTED" and len(observed) == 1
    assert "report" not in json.dumps(observed)
    assert client.post(
        "/api/v1/schedule/validate", json={"snapshot": plan["snapshot"], "result": body}
    ).json()["valid"]


def test_manual_single_item_context_survives_refinement_and_solver(plan):
    d, s = base(plan)
    chosen = values(d, "ITEM")[0]
    extra = chosen.model_copy(
        update={"id": "untouched", "title": "另一门课的实验", "kind": "FLEXIBLE"}, deep=True
    )
    s.items.append(extra)
    d.wholePlan = True
    d.planItemId = chosen.id
    revised = refine(d, s, Refinement(), "核对我的任务")
    assert revised.planItemId == chosen.id
    req = initial_request(s, revised, "one")
    assert req.affectedItemIds == [chosen.id]
    result = solve(req)
    assert result.operations and all(o.block.itemId == chosen.id for o in result.operations)
    assert not any(u.itemId == extra.id for u in result.unscheduled)
    validate_result(Problem(req), result)
    d.planItemId = extra.id
    with pytest.raises(Failure):
        initial_request(s, d, "invalid")
