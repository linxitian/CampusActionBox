"""Cross-minute coverage, preference scoring and edges of busy time."""

from datetime import timedelta

import pytest

from campus.boundary import Failure
from campus.scheduler.problem import Problem
from campus.scheduler.solver import solve
from campus.scheduler.timebox import lower
from test_solver import request, slots, tasks


def clock(value):
    return f"2026-11-30T{value}:00+08:00"


def block(step, a, b, mobility="MOVABLE"):
    return dict(
        id="b" + step,
        itemId="report",
        stepId=step,
        startAt=clock(a),
        endAt=clock(b),
        mobility=mobility,
        status="ACTIVE",
        source="USER",
        revision=1,
    )


@pytest.mark.parametrize("fallback", [True, False])
@pytest.mark.parametrize("elapsed", [0, 1, 12, 29.5])
def test_active_predecessor_is_still_fully_planned(plan, fallback, elapsed):
    s = tasks(plan, [30, 30, 30])
    s["courseRules"] = []
    s["blocks"] = [
        block("0", "09:00", "09:30"),
        block("1", "09:40", "10:10"),
        block("2", "10:20", "10:50"),
    ]
    q = request(plan)
    q.snapshot.now += timedelta(minutes=elapsed)
    p = Problem(q)
    assert p.units[("report", "0")].need == 0
    assert p.days[0].budget == 360 - (30 - int(elapsed + 0.5))
    result = solve(q, force_fallback=fallback)
    slots(q, result)
    assert not result.unscheduled and not result.operations


@pytest.mark.parametrize("fallback", [True, False])
def test_preferred_start_inside_open_window_uses_max_weight_and_respects_deadline(plan, fallback):
    s = tasks(plan, [45])
    s["courseRules"] = []
    item = s["items"][-1]
    item["deadlineAt"] = clock("19:00")
    p = s["preferences"]
    for start, weight in [(13, 50), (13, 50), (17, 80)]:
        p["rules"].append(
            dict(
                weekday=1,
                localDate=None,
                startMinute=start * 60,
                endMinute=(start + 1) * 60,
                kind="PREFERRED",
                weight=weight,
                reason="",
            )
        )

    def first():
        q = request(plan)
        result = solve(q, force_fallback=fallback)
        assert not result.unscheduled
        return slots(q, result)[("report", "0")][0][0] - lower(q.snapshot.now)

    assert first() == 480
    item["deadlineAt"] = clock("14:00")
    assert first() == 240
    item["deadlineAt"] = clock("10:00")
    assert first() == 0


@pytest.mark.parametrize("fallback", [True, False])
def test_recent_event_buffer_and_stale_course_projection(plan, fallback):
    s = plan["snapshot"]
    s["courseRules"] = []
    meeting, _, ghost = s["blocks"]
    meeting.update(startAt=clock("08:00"), endAt=clock("08:55"))
    s["blocks"] = [meeting]
    s["preferences"]["bufferMinutes"] = 15
    q = request(plan)
    result = solve(q, force_fallback=fallback)
    assert slots(q, result)[("report", None)][0][0] == lower(q.snapshot.now) + 10
    s["blocks"].append(ghost)
    with pytest.raises(Failure):
        Problem(request(plan))


def test_greedy_lock_deadline_precedes_even_strong_preference(plan):
    s = tasks(plan, [30, 30])
    s["blocks"] = [block("1", "09:40", "10:10", "LOCKED")]
    s["courseRules"] = []
    s["preferences"]["rules"].append(
        dict(
            weekday=1,
            localDate=None,
            startMinute=1020,
            endMinute=1080,
            kind="PREFERRED",
            weight=100,
            reason="",
        )
    )
    q = request(plan)
    r = solve(q, force_fallback=True)
    assert r.solverStatus == "FALLBACK"
    assert slots(q, r)[("report", "0")][0][1] == lower(q.snapshot.now) + 30


@pytest.mark.parametrize("fallback", [True, False])
def test_irreparable_lock_outside_current_scope_does_not_disable_unrelated_task(plan, fallback):
    s = tasks(plan, [90, 30])
    s["blocks"] = [block("1", "09:30", "10:00", "LOCKED")]
    s["items"].append(dict(s["items"][-1], id="other", title="申请表"))
    plan["affectedItemIds"] = ["other"]
    q = request(plan)
    r = solve(q, force_fallback=fallback)
    assert r.solverStatus in ("FALLBACK", "OPTIMAL", "FEASIBLE")
    assert set(slots(q, r)) == {("other", None)}
