"""Adversarially mixed but synthetic Chinese notices and follow-up corrections."""

import asyncio
import io
from datetime import date, datetime
from copy import deepcopy

import httpx
import pytest
from PIL import Image
from campus.ai.drafts import create_draft, refine, values, overlay
from campus.ai.provider import Provider, prepare_image
from campus.ai.partial import allow_partial, resolve_time
from campus.ai.semantics import preferences, closest
from campus.ai.shapes import (
    Finding,
    Findings,
    PreferencePatch,
    RulePatch,
    Refinement,
    Edit,
    CalendarPatch,
)
from campus.config import Config
from campus.boundary import Failure
from test_ai import snap, fixed
from test_dialogue import base


def stamp(day, hm):
    return datetime.fromisoformat(f"{day}T{hm}:00+08:00")


def test_clause_anchor_and_explicit_screenshot_without_publication_year_rollover(plan):
    s = snap(plan)
    evidence = "今天15:00到16:00班会，明天17:00交报告"
    d = create_draft(
        Findings(
            items=[
                fixed(
                    title="班会",
                    evidence=evidence,
                    startAt=stamp("2026-12-01", "15:00"),
                    endAt=stamp("2026-12-01", "16:00"),
                ),
                Finding(
                    title="报告",
                    evidence=evidence,
                    kind="FLEXIBLE",
                    deadlineAt=stamp("2026-11-30", "17:00"),
                    minutes=30,
                ),
            ]
        ),
        s,
        None,
        False,
    )
    assert values(d, "BLOCK")[0].startAt.date() == s.now.date()
    assert values(d, "ITEM")[1].deadlineAt.date() == date(2026, 12, 1)
    for raw, expected in [("1月5日", 2027), ("2026年1月5日", 2026), ("今年1月5日", 2026)]:
        d = create_draft(
            Findings(
                items=[
                    fixed(
                        evidence=raw + "（周二）15:00-16:00班会",
                        title="班会",
                        startAt=stamp("2026-01-05", "15:00"),
                        endAt=stamp("2026-01-05", "16:00"),
                    )
                ]
            ),
            s,
            None,
            True,
        )
        assert values(d, "BLOCK")[0].startAt.year == expected


def test_multiple_replace_and_overnight_segments(plan):
    s = snap(plan)
    rules = [
        RulePatch(operation="REPLACE", kind="AVAILABLE", days=[1], start=a, end=z)
        for a, z in [(480, 600), (780, 1020), (1380, 60)]
    ]
    prefs, issues = preferences(s.preferences, PreferencePatch(rules=rules))
    assert not issues
    assert [(r.weekday, r.startMinute, r.endMinute) for r in prefs.rules if r.kind == "AVAILABLE"] == [
        (1, 480, 600),
        (1, 780, 1020),
        (1, 1380, 1440),
        (2, 0, 60),
    ]
    assert any(r.kind == "PROTECTED" for r in prefs.rules)


def test_same_evidence_distinct_cancellations_and_expanded_odd_week_match(plan):
    s = snap(plan)
    s.courseRules[0].weeks = list(range(1, 17, 2))
    rows = [
        Finding(
            title="高数",
            kind="COURSE",
            intent="CANCEL_CLASS",
            originalLocalDate=day,
            evidence="高数11月30日、12月14日停课",
        )
        for day in [date(2026, 11, 30), date(2026, 12, 14)]
    ]
    d = create_draft(Findings(items=rows), s, None, False)
    assert len(values(d, "COURSE_EXCEPTION")) == 2
    same = Finding(
        title="高数",
        kind="COURSE",
        weekday=1,
        startPeriod=1,
        endPeriod=1,
        parity="odd",
        evidence="高数周一单周第一节",
    )
    d = create_draft(Findings(items=[same]), s, None, False)
    assert not values(d, "COURSE_RULE") and len(overlay(s, d).courseRules) == 1


def test_consolidate_related_project_updates_and_cancellation(plan):
    s = snap(plan)
    orig = s.items[-1]
    info = dict(title=orig.title, kind="PROJECT", intent="UPDATE", evidence="修改实验报告")
    a = Finding(**info, location="实验室")
    b = Finding(**info, reminderMinutes=30, deadlineAt=orig.deadlineAt)
    assert closest(b, s)[1] >= 0.65
    d = create_draft(Findings(items=[a, b]), s, None, False)
    assert len(values(d, "ITEM")) == 1
    item = overlay(s, d).items[-1]
    assert item.location == "实验室" and item.reminderMinutes == 30 and item.kind == "FLEXIBLE"
    cancel = Finding(kind="PROJECT", title=orig.title, intent="CANCEL", evidence="取消实验报告")
    c = create_draft(Findings(items=[a, b, cancel, cancel]), s, None, False)
    assert len(c.operations) == 1 and c.operations[0].op == "DELETE_OBJECT"
    assert orig.id not in {i.id for i in overlay(s, c).items}


def test_edit_after_checks_cycles_even_without_a_plan_and_preserves_partial_progress(plan):
    d, s = base(plan)
    d.ambiguities = []
    with pytest.raises(Failure, match="INVALID_DOMAIN"):
        refine(
            d,
            s,
            Refinement(edits=[Edit(index=1, step=1, after=[3], autoPlan=False)]),
            "第一步放到第三步之后",
        )
    a, b, c = values(d, "STEP")
    a.status = "COMPLETED"
    a.remainingMinutes = 0
    b.remainingMinutes = 30
    c.status = "CANCELLED"
    d.dependencies = d.dependencies[:1]
    revised = refine(d, s, Refinement(edits=[Edit(index=1, minutes=100)]), "时长改为100分钟")
    a, b, c = values(revised, "STEP")
    assert b.estimatedMinutes == 70 and b.remainingMinutes == 50 and c.estimatedMinutes == 15
    assert values(revised, "ITEM")[0].remainingMinutes == 50
    assert values(revised, "ITEM")[0].estimatedMinutes == 100


def test_invalid_legacy_start_hint_and_partial_midnight(plan):
    s = snap(plan)
    d = create_draft(Findings(items=[fixed(evidence="明天23:30开会", endAt=None)]), s, None, False)
    item = values(d, "ITEM")[0]
    item.pendingTime = None
    d.ambiguities[-1].proposedValue = "invalid"
    allow_partial(d, s)
    assert item.pendingTime.startMinute is None
    resolve_time(
        d, item, s, Edit(index=1, localDate=date(2026, 12, 1), startClock="23:30", endClock="00:15")
    )
    a = values(d, "BLOCK")[0]
    assert (a.endAt - a.startAt).total_seconds() == 45 * 60


def test_empty_patches_preserve_preview_on_question(plan, client, monkeypatch):
    d, s = base(plan)

    async def ask(*args):
        return Refinement(calendar=CalendarPatch(), temporary=PreferencePatch(reply="按原顺序安排。"))

    monkeypatch.setattr(client.app.state.model, "ask", ask)
    resp = client.post(
        "/api/v1/ai/draft/refine",
        json=dict(
            draft=d.model_dump(mode="json", exclude_unset=True),
            requestId="reply",
            snapshot=s.model_dump(mode="json", exclude_unset=True),
            instruction="为什么？",
        ),
    )
    assert resp.status_code == 200
    assert resp.json()["replyOnly"] and resp.json()["conversation"][-1]["assistant"] == "按原顺序安排。"


def test_palette_transparency_and_single_user_turn_format_retry(monkeypatch):
    im = Image.new("P", (16, 16))
    im.putpalette([0, 0, 0, 255, 255, 255])
    b = io.BytesIO()
    im.save(b, format="PNG", transparency=0)
    assert min(Image.open(io.BytesIO(prepare_image(b.getvalue(), "image/png"))).getpixel((8, 8))) >= 250
    calls = []

    async def respond(*args, **kw):
        calls.append(deepcopy(kw["json"]["messages"]))
        value = "{}" if len(calls) == 1 else '{"items":[]}'
        return httpx.Response(200, json={"choices": [{"message": {"content": value}}]})

    monkeypatch.setattr(httpx.AsyncClient, "post", respond)
    provider = Provider(Config(base="https://invalid.example", key="fixture", text_model="test"))
    asyncio.run(provider.ask(Findings, "test", {}))
    assert len(calls) == 2 and calls[0] != calls[1]
    assert all([m["role"] for m in call] == ["system", "user"] for call in calls)


def test_preference_reference_local_time_and_factual_answer(client, monkeypatch, plan):
    calls = []

    async def ask(cls, prompt, payload):
        calls.append(payload)
        return PreferencePatch(
            rules=[RulePatch(days=[7], start=1140, end=1260, kind="PROTECTED")],
            reply="建议每天最多 6 小时",
        )

    monkeypatch.setattr(client.app.state.model, "ask", ask)
    body = {"requestId": "p", "text": "明晚七点到九点休息", "current": plan["snapshot"]["preferences"]}
    response = client.post(
        "/api/v1/ai/preferences/parse", json=body | {"referenceAt": "2026-12-13T16:35:00Z"}
    )
    assert response.status_code == 200
    assert calls[-1]["today"] == "2026-12-14" and calls[-1]["tomorrow"] == "2026-12-15"
    assert calls[-1]["dayOfWeek"] == 1 and calls[-1]["referenceAt"].endswith("+08:00")
    output = response.json()
    reply = output["conversation"][-1]["assistant"]
    assert "仅 2026-12-15" in reply and "19:00–21:00" in reply and "每天最多" not in reply
    assert output["proposed"]["rules"][-1]["weekday"] is None
    assert output["proposed"]["rules"][-1]["localDate"] == "2026-12-15"
    legacy = client.post("/api/v1/ai/preferences/parse", json=body | {"text": "每周日晚上七点到九点休息"})
    assert legacy.status_code == 200 and "每周日" in legacy.json()["conversation"][-1]["assistant"]
    assert calls[-1]["referenceAt"].endswith("+08:00")
    assert (
        client.post(
            "/api/v1/ai/preferences/parse", json=body | {"referenceAt": "2026-12-13T12:00:00"}
        ).status_code
        == 422
    )


def test_relative_temporary_rules_handle_midnight_and_preserve_mixed_scopes():
    from campus.ai.semantics import scoped_preferences

    patch = PreferencePatch(
        rules=[
            RulePatch(days=[7], start=1320, end=1440, kind="PROTECTED"),
            RulePatch(days=[1], start=0, end=120, kind="PROTECTED"),
        ]
    )
    anchor = date(2026, 12, 13)
    out = scoped_preferences(patch, "今晚十点到凌晨两点留给我休息", anchor)
    assert [r.localDate for r in out.rules] == [anchor, date(2026, 12, 14)]
    assert not any(r.days for r in out.rules)
    for text in ["今天上午，明天晚上", "今晚和每周一", "从明天开始每天晚上", "下周休息"]:
        assert scoped_preferences(patch, text, anchor) == patch
