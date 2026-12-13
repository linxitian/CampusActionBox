"""The advisory model never owns calendar times or the permission set."""

import asyncio
import json
from copy import deepcopy

import pytest

from campus.boundary import Failure
from campus.scheduler import advisor


def use_model(client, monkeypatch, response):
    sent = []

    async def ask(schema, prompt, payload):
        sent.append(payload)
        if isinstance(response, Exception):
            raise response
        if response == "slow":
            await asyncio.sleep(5)
        return schema.model_validate(response)

    monkeypatch.setattr(client.app.state.model, "enabled", lambda: True)
    monkeypatch.setattr(client.app.state.model, "ask", ask)
    return sent


def replan(client, plan):
    r = client.post("/api/v1/schedule/replan", json=plan)
    assert r.status_code == 200, r.text
    data = r.json()
    body = dict(snapshot=plan["snapshot"], result=data, affectedItemIds=plan["affectedItemIds"])
    assert client.post("/api/v1/schedule/validate", json=body).json()["valid"]
    return data


def test_soft_guidance_changes_order_without_private_text_or_user_override(client, plan, monkeypatch):
    s = plan["snapshot"]
    s["blocks"].pop(1)
    s["items"][-1].update(title="只在本机", description="隐私", location="楼顶")
    s["items"].append(dict(deepcopy(s["items"][-1]), id="second"))
    s["preferences"]["maxDailyTaskMinutes"] = 60
    plan["affectedItemIds"] = []
    calls = use_model(
        client,
        monkeypatch,
        dict(focus=[dict(index=1, weight=1), dict(index=2, weight=9)], reason="CAPACITY"),
    )
    baseline = client.post("/api/v1/schedule/plan", json=plan).json()
    assert "replanMode" not in baseline and not calls
    first = baseline["operations"][0]["block"]["itemId"]
    # Send the opposite preference to the one legal hour.
    if first == "second":
        calls = use_model(
            client,
            monkeypatch,
            dict(focus=[dict(index=1, weight=9), dict(index=2, weight=1)], reason="CAPACITY"),
        )
    r = replan(client, plan)
    assert r["replanMode"] == "ASSISTED" and "AI" in r["explanation"]
    assert r["operations"][0]["block"]["itemId"] != first
    assert len(r["unscheduled"]) == 1
    assert len(calls) == 1 and len(calls[0]["units"]) == 2
    raw = json.dumps(calls, ensure_ascii=False)
    for private in [
        "只在本机",
        "隐私",
        "楼顶",
        "report",
        "second",
        "2026-",
        "班会",
        "午餐",
        "Asia/Shanghai",
    ]:
        assert private not in raw
    s["items"][-2].update(priority=100, prioritySource="USER")
    sent = use_model(client, monkeypatch, dict(focus=[dict(index=1, weight=10)], reason="DEADLINE"))
    assert replan(client, plan)["operations"][0]["block"]["itemId"] == "report"
    assert len(sent[0]["units"]) == 1
    plan["affectedItemIds"] = ["report"]
    assert replan(client, plan)["replanMode"] == "RULES"
    assert len(sent) == 1


@pytest.mark.parametrize(
    "answer",
    [
        dict(focus=[dict(index=2, weight=7)], reason="CAPACITY"),
        dict(focus=[dict(index=1, weight=0), dict(index=1, weight=9)], reason="CAPACITY"),
        dict(focus=[dict(index=1, weight=11)], reason="CAPACITY"),
        dict(focus=[], reason="CAPACITY", operations=[dict(op="REMOVE_BLOCK")]),
        Failure(503, "AI_UNAVAILABLE", "unreachable"),
        "slow",
    ],
)
def test_unavailable_unsafe_or_slow_model_keeps_rule_result(client, plan, monkeypatch, answer):
    baseline = replan(client, plan)
    assert baseline["replanMode"] == "RULES"
    monkeypatch.setattr(advisor, "TIMEOUT_SECONDS", 0.02)
    calls = use_model(client, monkeypatch, answer)
    assert replan(client, plan) == baseline
    plan["baseRevision"] -= 1
    assert client.post("/api/v1/schedule/replan", json=plan).status_code == 409
    assert len(calls) == 1


def test_advice_cannot_change_courses_fixed_or_locked(client, plan, monkeypatch):
    calls = use_model(client, monkeypatch, dict(focus=[dict(index=1, weight=10)], reason="STABILITY"))
    r = replan(client, plan)
    assert r["replanMode"] == "ASSISTED"
    assert [op["blockId"] for op in r["operations"]] == ["report-b"]
    plan["snapshot"]["blocks"][1].update(mobility="LOCKED", status="BLOCKED")
    locked = replan(client, plan)
    assert all(op["op"] == "CREATE_BLOCK" for op in locked["operations"])
    assert locked["warnings"] and locked["replanMode"] == "RULES"
    assert len(calls) == 1
