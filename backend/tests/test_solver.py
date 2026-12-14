from copy import deepcopy
from datetime import date
import json

import pytest
from hypothesis import example, given, settings, strategies as st

from campus.boundary import Failure, decode
from campus.dto import PlanRequest, PlanResult
from campus.scheduler.problem import Problem
from campus.scheduler.ordering import estimate, priority, topology
from campus.scheduler.timebox import local, subtract, zone, lower, course_blocks
from campus.scheduler.solver import solve
from campus.scheduler.validate import validate_result, unpack
from conftest import fixture


def request(data):
    return decode(PlanRequest, json.dumps(data))


def slots(payload, result):
    p = Problem(payload)
    validate_result(p, result)
    return unpack(p, result)


def tasks(plan, durations, chain=True):
    snap = plan["snapshot"]
    item = snap["items"][-1]
    snap["blocks"] = []
    item["kind"] = "PROJECT"
    item["deadlineAt"] = None
    item["sessionPolicy"]["splittable"] = True
    snap["steps"] = [
        dict(
            id=str(j),
            itemId="report",
            title="step" + str(j),
            description="",
            estimatedMinutes=n,
            remainingMinutes=n,
            status="PENDING",
            deadlineAt=None,
            sessionPolicy=deepcopy(item["sessionPolicy"]),
            revision=1,
        )
        for j, n in enumerate(durations)
    ]
    snap["dependencies"] = (
        [dict(predecessorId=str(i - 1), successorId=str(i)) for i in range(1, len(durations))]
        if chain
        else []
    )
    return snap


def test_golden_fixtures():
    cases = fixture("algorithm-cases")
    for c in cases["intervalCases"]:
        assert subtract(c["available"], c["busy"]) == list(map(tuple, c["expectedFree"]))
    for c in cases["dependencyCases"]:
        if "error" in c:
            with pytest.raises(Failure):
                topology(c["nodes"], c["edges"])
        else:
            assert topology(c["nodes"], c["edges"]) == c["expectedOrder"]
    assert estimate(20, 40, 65) == (41, "PERT")
    assert estimate(20, 40, 65, ratios=[10] * 4) == (41, "PERT")
    assert estimate(20, 40, 65, ratios=[10] * 5) == (82, "PERT_CALIBRATED")
    assert estimate(10, 10, 10, 3) == (3, "USER")
    assert priority(-1, 100, 50, 0, 5, 100) == 100
    assert priority(None, 20, 20, 30, 1, user=1) == 1
    for day, minutes in [(date(2026, 3, 8), 150), (date(2026, 11, 1), 90)]:
        with pytest.raises(Failure):
            local(day, minutes, zone("America/New_York"))
    with pytest.raises(Failure):
        estimate(10, 5, 45)


@pytest.mark.parametrize("fallback", [False, True])
def test_schedule_overlap_and_stability(plan, fallback):
    payload = request(plan)
    res = solve(payload, force_fallback=fallback)
    assert res.solverStatus == ("FALLBACK" if fallback else "OPTIMAL")
    assert len(res.operations) == 1
    assert res.operations[0].blockId == "report-b"
    assert not res.unscheduled
    slots(payload, res)
    plan["snapshot"]["blocks"][1].update(
        startAt="2026-11-30T13:00:00+08:00", endAt="2026-11-30T14:00:00+08:00"
    )
    assert not solve(request(plan), force_fallback=fallback).operations


@pytest.mark.parametrize(
    "mode",
    [
        "stale",
        "old",
        "fixed",
        "course",
        "past",
        "lunch",
        "overtime",
        "short",
        "overlap",
        "unknown",
        "twice",
        "whitelist",
    ],
)
def test_reject_illegal(plan, mode):
    raw = fixture("plan-result")
    op = raw["operations"][0]
    if mode == "stale":
        raw["baseRevision"] = 0
    if mode == "old":
        op["expectedRevision"] = 0
    if mode == "fixed":
        op["blockId"] = "meeting-b"
    if mode == "course":
        op["blockId"] = "cr1:2026-11-30"
    if mode == "unknown":
        raw["solverStatus"] = "UNKNOWN"
    if mode == "twice":
        raw["operations"].append(op)
    if mode == "whitelist":
        plan["affectedItemIds"] = ["class"]
    if mode in ("lunch", "past", "overtime", "short", "overlap"):
        a, b = {
            "past": ("08:00", "09:00"),
            "lunch": ("12:00", "13:00"),
            "overtime": ("16:30", "17:30"),
            "short": ("13:00", "13:15"),
            "overlap": ("10:30", "11:30"),
        }[mode]
        op.update(startAt=f"2026-11-30T{a}:00+08:00", endAt=f"2026-11-30T{b}:00+08:00")
    with pytest.raises(Failure):
        validate_result(Problem(request(plan)), decode(PlanResult, json.dumps(raw)))


@pytest.mark.parametrize("fallback", [True, False])
def test_dependency_daily_limit_and_short_tail(plan, fallback):
    s = tasks(plan, [70, 20, 90])
    s["preferences"].update(maxDailyTaskMinutes=90, breakMinutes=15)
    p = request(plan)
    r = solve(p, force_fallback=fallback)
    blocks = slots(p, r)
    assert sum(b - a for pairs in blocks.values() for a, b in pairs) == 90
    assert blocks[("report", "1")][0][0] >= blocks[("report", "0")][-1][-1] + 15
    assert r.unscheduled[0].remainingMinutes == 90
    s["dailyUsage"] = [dict(localDate="2026-11-30", minutes=40)]
    p = request(plan)
    rr = solve(p, force_fallback=fallback)
    assert all(o.block.stepId == "0" for o in rr.operations)
    assert any(v.reason == "DEPENDENCY" for v in rr.unscheduled)
    s["dependencies"].append(dict(predecessorId="2", successorId="0"))
    with pytest.raises(Failure):
        solve(request(plan))


def test_partial_tail_and_location(plan):
    s = tasks(plan, [140])
    s["steps"][0]["executionWindows"] = [
        dict(startAt="2026-11-30T13:03:00+08:00", endAt="2026-11-30T15:03:00+08:00"),
        dict(startAt="2026-11-30T17:00:00+08:00", endAt="2026-11-30T17:20:00+08:00"),
    ]
    req = request(plan)
    res = solve(req)
    assert [b - a for a, b in slots(req, res)[("report", "0")]] == [120, 20]
    s["steps"][0]["sessionPolicy"]["splittable"] = False
    assert solve(request(plan)).unscheduled[0].remainingMinutes == 140


def test_moved_into_horizon_and_lock(plan):
    s = plan["snapshot"]
    s["courseRules"][0]["weeks"] = [1, 3, 5]
    s["courseExceptions"] = [
        dict(
            id="e1",
            ruleId="cr1",
            originalLocalDate="2026-09-07",
            action="MOVE",
            startAt="2026-11-30T09:00:00+08:00",
            endAt="2026-11-30T10:00:00+08:00",
            location="A",
            revision=3,
        )
    ]
    s["blocks"].pop()
    s["blocks"][1].update(mobility="LOCKED", status="BLOCKED")
    p = Problem(request(plan))
    assert [b.id for b in course_blocks(p.s, p.start, p.end)] == ["cr1:2026-09-07"]
    result = solve(p.request)
    assert all(o.op != "MOVE_BLOCK" for o in result.operations)
    assert result.warnings


def test_http_plan_validate_replan(client, plan):
    r = client.post("/api/v1/schedule/plan", json=plan)
    assert r.status_code == 200, r.text
    body = dict(snapshot=plan["snapshot"], result=r.json(), affectedItemIds=["report"])
    assert client.post("/api/v1/schedule/validate", json=body).json() == {"valid": True, "errors": []}
    body["result"]["operations"][0]["blockId"] = "meeting-b"
    assert not client.post("/api/v1/schedule/validate", json=body).json()["valid"]
    plan["baseRevision"] = 4
    resp = client.post("/api/v1/schedule/replan", json=plan)
    assert resp.status_code == 409 and resp.json()["requestId"] == "r1"
    plan["snapshot"]["items"] = []
    plan["baseRevision"] = 7
    assert client.post("/api/v1/schedule/replan", json=plan).status_code == 422


@settings(max_examples=100, deadline=None)
@given(st.lists(st.tuples(st.integers(0, 59), st.integers(1, 60)), max_size=20))
def test_intervals_point_oracle(pairs):
    busy = [(a, b) for a, b in pairs if a < b]
    actual = {m for a, b in subtract([(0, 60)], busy) for m in range(a, b)}
    assert actual == {m for m in range(60) if not any(a <= m < b for a, b in busy)}


@settings(max_examples=36, deadline=None)
@given(
    st.lists(st.integers(5, 110), min_size=1, max_size=4),
    st.integers(0, 20),
    st.integers(10, 330),
    st.booleans(),
    st.integers(0, 90),
)
@example([24, 26], 12, 50, False, 65)
def test_generated(durations, gap, cap, chain, offset):
    plan = fixture("plan-request")
    s = tasks(plan, durations, chain)
    s["preferences"].update(maxDailyTaskMinutes=cap, breakMinutes=gap)
    s["preferences"]["rules"][1].update(startMinute=650 + offset, endMinute=800 + offset)
    s["blocks"] = [fixture("plan-request")["snapshot"]["blocks"][0]]
    p = request(plan)
    original = p.model_dump_json()
    for fallback in [True, False]:
        result = solve(p, seconds=0.3, force_fallback=fallback)
        assert p.model_dump_json() == original
        assert result.solverStatus in ["OPTIMAL", "FEASIBLE", "FALLBACK"]
        data = slots(p, result)
        occupied = sorted((a, b, k[1]) for k, spans in data.items() for a, b in spans)
        assert sum(b - a for a, b, _ in occupied) <= cap
        start = lower(p.snapshot.now)
        for a, b, k in occupied:
            assert start <= a < b <= start + 720
            assert b <= start + 60 or a >= start + 150
            assert b <= start + 110 + offset or a >= start + 260 + offset
            if chain and int(k):
                pred = data["report", str(int(k) - 1)]
                assert max(z for _, z in pred) <= a
                assert sum(z - y for y, z in pred) == durations[int(k) - 1]
        assert all(l[1] + gap <= r[0] for l, r in zip(occupied, occupied[1:]))
        assert sum(b - a for a, b, _ in occupied) + sum(
            r.remainingMinutes for r in result.unscheduled
        ) == sum(durations)


def test_infeasible_preserved_successor_and_unknown(plan):
    s = tasks(plan, [90, 60])
    s["blocks"] = [
        dict(
            id="protected",
            itemId="report",
            stepId="1",
            startAt="2026-11-30T09:30:00+08:00",
            endAt="2026-11-30T10:30:00+08:00",
            mobility="LOCKED",
            source="USER",
            status="ACTIVE",
            revision=1,
        )
    ]
    payload = request(plan)
    result = solve(payload)
    assert result.solverStatus == "INFEASIBLE" and not result.operations
    assert solve(payload, force_fallback=True).solverStatus == "UNKNOWN"
    trial = fixture("plan-request")
    validate_result(Problem(request(trial)), decode(PlanResult, json.dumps(fixture("plan-result"))))


def test_large_incumbent_avoids_minute_fragments_when_budget_expires(plan):
    s = tasks(plan, [130, 880, 160])
    s["horizonEnd"] = "2026-12-07T08:00:00+08:00"
    s["preferences"]["rules"] = [
        dict(r, weekday=d) for r in s["preferences"]["rules"] for d in range(1, 8)
    ]
    s["preferences"]["breakMinutes"] = 10
    s["blocks"] = [fixture("plan-request")["snapshot"]["blocks"][0]]
    p = request(plan)
    solved = solve(p, seconds=0.4)
    timetable = slots(p, solved)
    assert not solved.unscheduled
    assert len(timetable[("report", "1")]) <= 12
    assert max(b - a for a, b in timetable[("report", "1")]) >= 90


@pytest.mark.parametrize("fallback", [True, False])
def test_coalesce_zero_gap_fragments_and_extend_in_place(plan, fallback):
    # 1. Existing touching zero-gap fragments merge and extend into a single continuous block.
    s = tasks(plan, [13, 149])
    s["horizonEnd"] = "2026-12-02T09:00:00+08:00"
    s["preferences"].update(breakMinutes=0, maxDailyTaskMinutes=360, preserveExistingPlans=True)
    s["preferences"]["rules"] = [
        dict(weekday=d, localDate=None, startMinute=540, endMinute=1260, kind="AVAILABLE", weight=100, reason="")
        for d in range(1, 8)
    ] + [
        dict(
            weekday=None,
            localDate="2026-11-30",
            startMinute=1260,
            endMinute=1380,
            kind="AVAILABLE",
            weight=100,
            reason="延长",
        )
    ]
    s["items"][-1]["executionWindows"] = [
        dict(startAt="2026-11-30T19:00:00+08:00", endAt="2026-11-30T23:00:00+08:00")
    ]
    s["blocks"] = [
        dict(
            id="b1",
            itemId="report",
            stepId="0",
            startAt="2026-11-30T19:00:00+08:00",
            endAt="2026-11-30T19:13:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        ),
        dict(
            id="b2",
            itemId="report",
            stepId="1",
            startAt="2026-11-30T19:13:00+08:00",
            endAt="2026-11-30T19:38:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        ),
        dict(
            id="b3",
            itemId="report",
            stepId="1",
            startAt="2026-11-30T19:38:00+08:00",
            endAt="2026-11-30T21:00:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        ),
    ]
    req = request(plan)
    res = solve(req, force_fallback=fallback)
    assert not res.unscheduled
    placed = slots(req, res)
    assert len(placed[("report", "1")]) == 1
    assert placed[("report", "1")][0][1] - placed[("report", "1")][0][0] == 149
    assert any(o.op == "MOVE_BLOCK" and o.blockId == "b2" for o in res.operations)
    assert any(o.op == "REMOVE_BLOCK" and o.blockId == "b3" for o in res.operations)

    # 2. Fresh zero-gap schedule for a >120m splittable step uses one continuous block, not touching splits.
    s["blocks"] = []
    req_fresh = request(plan)
    res_fresh = solve(req_fresh, force_fallback=fallback)
    assert not res_fresh.unscheduled
    assert len(slots(req_fresh, res_fresh)[("report", "1")]) == 1

    # 3. With breakMinutes=10, extending an existing block in place beats spawning an extra fragment.
    s2 = tasks(plan, [100], chain=False)
    s2["preferences"].update(breakMinutes=10, maxDailyTaskMinutes=360, preserveExistingPlans=True)
    s2["items"][-1]["executionWindows"] = [
        dict(startAt="2026-11-30T19:00:00+08:00", endAt="2026-11-30T23:00:00+08:00")
    ]
    s2["blocks"] = [
        dict(
            id="ext-b",
            itemId="report",
            stepId="0",
            startAt="2026-11-30T20:00:00+08:00",
            endAt="2026-11-30T21:00:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        )
    ]
    req_ext = request(plan)
    res_ext = solve(req_ext, force_fallback=fallback)
    assert not res_ext.unscheduled
    assert len(res_ext.operations) == 1
    assert res_ext.operations[0].op == "MOVE_BLOCK" and res_ext.operations[0].blockId == "ext-b"
    assert res_ext.operations[0].startAt.strftime("%H:%M") == "20:00"
    assert res_ext.operations[0].endAt.strftime("%H:%M") == "21:40"

    # 4. When an occupied interval blocks extension, preserve existing block instead of moving it away.
    s2["items"][-1]["executionWindows"] = [
        dict(startAt="2026-11-30T14:00:00+08:00", endAt="2026-11-30T15:00:00+08:00"),
        dict(startAt="2026-11-30T17:00:00+08:00", endAt="2026-11-30T21:00:00+08:00"),
    ]
    s2["blocks"][0].update(startAt="2026-11-30T14:00:00+08:00", endAt="2026-11-30T15:00:00+08:00")
    req_sep = request(plan)
    res_sep = solve(req_sep, force_fallback=fallback)
    assert not res_sep.unscheduled
    assert len(res_sep.operations) == 1 and res_sep.operations[0].op == "CREATE_BLOCK"
    assert len(slots(req_sep, res_sep)[("report", "0")]) == 2

    # 5. Midnight boundary is never merged across days even when breakMinutes=0.
    s3 = tasks(plan, [120], chain=False)
    s3["preferences"].update(breakMinutes=0, maxDailyTaskMinutes=360, preserveExistingPlans=True)
    s3["preferences"]["rules"] = [
        dict(weekday=d, localDate=None, startMinute=0, endMinute=1440, kind="AVAILABLE", weight=100, reason="")
        for d in range(1, 8)
    ]
    s3["items"][-1]["executionWindows"] = [
        dict(startAt="2026-11-30T23:00:00+08:00", endAt="2026-12-01T01:00:00+08:00")
    ]
    s3["blocks"] = [
        dict(
            id="day1",
            itemId="report",
            stepId="0",
            startAt="2026-11-30T23:00:00+08:00",
            endAt="2026-12-01T00:00:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        ),
        dict(
            id="day2",
            itemId="report",
            stepId="0",
            startAt="2026-12-01T00:00:00+08:00",
            endAt="2026-12-01T01:00:00+08:00",
            mobility="MOVABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        ),
    ]
    req_mid = request(plan)
    res_mid = solve(req_mid, force_fallback=fallback)
    assert not res_mid.unscheduled
    assert len(slots(req_mid, res_mid)[("report", "0")]) == 2
