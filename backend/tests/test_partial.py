"""Incomplete imports, follow-up facts and calculation boundaries."""

from datetime import date, datetime
import json

import pytest

from campus.ai.drafts import create_draft, initial_request, overlay, refine, refine_context, values
from campus.ai.partial import allow_partial
from campus.ai.shapes import Finding, Findings, Parts, Refinement, Three
from campus.boundary import Failure, validator
from campus.dto import Draft, PlanRequest, Snapshot
from campus.scheduler.solver import solve
from campus.scheduler.timebox import course_blocks, lower


def empty(plan):
    s = Snapshot.model_validate_json(json.dumps(plan["snapshot"]))
    s.items = []
    s.blocks = []
    s.semesters = []
    s.courseRules = []
    return s


def patch(d, s, info, instruction):
    return refine(d, s, Refinement.model_validate_json(json.dumps(info)), instruction)


def event(title="组会", hour=15):
    return Finding(
        kind="FIXED",
        title=title,
        evidence=f"明天{hour}点{title}",
        startAt=datetime.fromisoformat(f"2026-12-01T{hour}:00:00+08:00"),
    )


def preview(s, items):
    d = create_draft(Findings(items=items), s, None, False)
    allow_partial(d, s)
    return d


def test_partial_event_and_unspecified_work_accepted_without_schedule_dont_occupy_time(plan):
    s = empty(plan)
    d = preview(
        s,
        [
            event(),
            Finding(kind="FLEXIBLE", title="交表", evidence="交表", estimate=Three(o=10, m=15, p=25)),
        ],
    )
    assert not any(q.blocking for q in d.ambiguities)
    assert not values(d, "BLOCK") and not initial_request(s, d, "first")
    assert [i.pendingTime.startMinute for i in values(d, "ITEM")] == [900, None]
    validator("Draft").validate(d.model_dump(mode="json", exclude_unset=True))
    snapshot = overlay(s, d)
    request = PlanRequest(
        requestId="next",
        reason="APP_RESUMED",
        snapshot=snapshot,
        baseRevision=s.revision,
        affectedItemIds=[],
    )
    r = solve(request)
    assert not r.operations and not r.unscheduled
    # Model mixed the other event's date into "today". The actual command is authoritative.
    changed = patch(
        d,
        s,
        {
            "edits": [
                {"index": 1, "endClock": "16:00", "location": "A205"},
                {"index": 2, "deadlineAt": "2026-12-01T17:00:00+08:00", "minutes": 30},
            ]
        },
        "组会下午四点结束，地点在A205。交表预计30分钟，今天十七点截止。",
    )
    assert values(changed, "ITEM")[1].deadlineAt.date() == date(2026, 11, 30)
    assert not any(i.pendingTime for i in values(changed, "ITEM"))
    fixed = values(changed, "BLOCK")[0]
    assert (
        fixed.endAt.hour == 16 and fixed.startAt.hour == 15 and fixed.startAt.date() == date(2026, 12, 1)
    )
    assert solve(initial_request(s, changed, "order")).operations
    assert len(s.items) == 0 and values(d, "ITEM")[0].pendingTime


def test_can_supply_facts_in_either_order_and_fill_missing_only_across_multiple_items(plan):
    s = empty(plan)
    d = preview(s, [event(), event("讲座", 18), Finding(kind="FIXED", title="面试", evidence="面试")])
    d = patch(
        d,
        s,
        {
            "edits": [
                {"index": 1, "endClock": "16:50", "location": "保留"},
                {"index": 3, "endClock": "11:40", "reminderMinutes": 5},
            ]
        },
        "第一项到16:50，面试11:40结束",
    )
    assert values(d, "ITEM")[2].pendingTime.endMinute == 700
    d = patch(
        d,
        s,
        {"batch": {"scope": "EVENTS", "minutes": 30, "location": "图书馆", "onlyMissing": True}},
        "所有没写结束时间的活动都按半小时算，补上缺失地点图书馆",
    )
    assert [i.location for i in values(d, "ITEM")] == ["保留", "图书馆", "图书馆"]
    assert [b.endAt.minute for b in values(d, "BLOCK")] == [50, 30]
    d = patch(
        d,
        s,
        {"edits": [{"index": 3, "localDate": "2026-12-01", "startClock": "10:40"}]},
        "面试明天十点四十开始",
    )
    assert len(values(d, "BLOCK")) == 3 and not values(d, "ITEM")[2].pendingTime
    assert values(d, "ITEM")[2].reminderMinutes == 5
    assert not any(q.blocking for q in d.ambiguities)


def test_mixed_untimed_and_dated_items_do_not_suppress_real_plan(plan):
    s = empty(plan)
    f = Finding(
        kind="FLEXIBLE",
        title="打印",
        evidence="今天下午三点前打印",
        minutes=15,
        deadlineAt=datetime.fromisoformat("2026-11-30T15:00+08:00"),
    )
    d = preview(s, [f, event()])
    req = initial_request(s, d, "mixed")
    assert req and len(req.snapshot.items) == 2
    res = solve(req)
    assert [o.block.itemId for o in res.operations] == [values(d, "ITEM")[0].id]
    assert not res.unscheduled


def test_no_implicit_time_but_explicit_opt_in_uses_an_available_slot(plan):
    s = empty(plan)
    d = preview(s, [Finding(title="背单词", kind="FLEXIBLE", evidence="背单词")])
    assert not initial_request(s, d, "none")
    enriched = patch(
        d, s, {"edits": [{"index": 1, "location": "图书馆", "minutes": 25}]}, "在图书馆，预计25分钟"
    )
    assert values(enriched, "ITEM")[0].pendingTime
    ready = patch(enriched, s, {"edits": [{"index": 1, "autoPlan": True}]}, "帮我找空档")
    assert not values(ready, "ITEM")[0].pendingTime
    assert solve(initial_request(s, ready, "approved")).operations


def test_calendar_patch_across_turns_keeps_matching_slots_and_graph_independent(plan):
    s = empty(plan)
    d = preview(
        s,
        [
            Finding(
                kind="COURSE",
                title="物理",
                evidence="物理周一前8周",
                weekday=1,
                startPeriod=1,
                endPeriod=2,
                weeks=list(range(1, 9)),
                teacher="甲",
            ),
            Finding(
                kind="COURSE",
                title="物理",
                evidence="物理周一后8周",
                weekday=1,
                startPeriod=1,
                endPeriod=2,
                weeks=list(range(9, 17)),
            ),
            Finding(kind="COURSE", title="实验", evidence="实验课周四", weekday=4, location="B203"),
        ],
    )
    assert not d.ambiguities and not initial_request(s, d, "partial")
    assert len(refine_context(d, s)[0]["sessions"]) == 2
    first = patch(
        d,
        s,
        {"calendar": {"currentWeek": 13}, "edits": [{"index": 1, "slot": 2, "teacher": "乙"}]},
        "这周第13周，物理后八周老师是乙",
    )
    assert first.calendar.week1Monday == date(2026, 9, 7) and first.inferredWeekCount
    assert first.calendar.weekCount == 16 and not values(first, "COURSE_RULE")
    second = patch(
        first,
        s,
        {
            "calendar": {
                "weekCount": 18,
                "patterns": [{"first": 1, "last": 4, "start": "08:00", "length": 45, "gap": 10}],
            },
            "edits": [{"index": 2, "startPeriod": 3, "endPeriod": 4, "weeks": [2, 4, 6]}],
        },
        "18周，上午8点开始四节，每节45分钟，课间10分钟，实验第3至4节，第2、4、6周",
    )
    assert [r.teacher for r in values(second, "COURSE_RULE")][:2] == ["甲", "乙"]
    assert values(second, "COURSE_RULE")[2].location == "B203"
    assert not any(i.pendingCourses for i in values(second, "ITEM"))
    cal = overlay(s, second)
    assert len(course_blocks(cal, lower(s.now), lower(s.horizonEnd))) == 1
    assert not s.semesters and not s.items and not second.inferredWeekCount
    assert not first.calendar.periods
    with pytest.raises(Failure):
        patch(
            second,
            s,
            {"calendar": {"periods": [{"periodNo": 2, "start": "08:15", "end": "09:00"}]}},
            "节次交叉",
        )
    assert second.calendar.periods[1].startMinute == 535


def test_partial_calendar_without_monday_survives_later_import_and_binds_once(plan):
    s = empty(plan)
    d = preview(
        s,
        [
            Finding(
                kind="COURSE", title="实验", evidence="周一第1节", weekday=1, startPeriod=1, weeks=[1, 2]
            )
        ],
    )
    d = patch(
        d,
        s,
        {"calendar": {"periods": [{"periodNo": 1, "start": "10:00", "end": "10:40"}]}},
        "第一节10:00-10:40",
    )
    saved = overlay(s, d)
    assert saved.pendingCalendars and not saved.semesters
    d2 = Draft(
        id="supplement",
        baseRevision=s.revision,
        draftRevision=1,
        dependencies=[],
        ambiguities=[],
        operations=[d.operations[0].model_copy(deep=True)],
        dependencyReplaceItemIds=[],
        summary="",
        plan=None,
    )
    d2.operations[0].expectedRevision = 1
    d2 = patch(
        d2, saved, {"calendar": {"week1Monday": "2026-11-23", "weekCount": 16}}, "从11月23日开始共16周"
    )
    final = overlay(saved, d2)
    assert not final.pendingCalendars and len(final.semesters) == len(final.courseRules) == 1
    assert len(course_blocks(final, lower(s.now), lower(s.horizonEnd))) == 1


def test_busy_solver_keeps_proposal_and_returns_no_operations_on_formal_calendar(
    client, monkeypatch, plan
):
    s = empty(plan)

    async def ask(schema, *args):
        if schema is Parts:
            return Parts(steps=[])
        assert schema is Findings
        return Findings(
            items=[Finding(title="交表", evidence="今天交表", kind="FLEXIBLE", minutes=30, autoPlan=True)]
        )

    async def fail(*args):
        raise Failure(429, "SOLVER_BUSY", "繁忙")

    monkeypatch.setattr(client.app.state.model, "ask", ask)
    monkeypatch.setattr("campus.ai.api.compute", fail)
    r = client.post(
        "/api/v1/ai/import/analyze",
        json={
            "text": "今天交表",
            "requestId": "defer",
            "referenceAt": None,
            "snapshot": s.model_dump(mode="json", exclude_unset=True),
        },
    )
    assert r.status_code == 200 and r.json()["planDeferred"] and r.json()["plan"] is None
    assert len(r.json()["operations"]) == 1


@pytest.mark.parametrize("images", [False, True])
def test_reminder_offset_is_not_a_meeting_duration_even_on_relative_screenshot(plan, images):
    s = empty(plan)
    f = event()
    f.evidence = "明天15:00组会，提前15分钟提醒，结束时间待定"
    f.minutes = f.reminderMinutes = 15
    f.endAt = datetime.fromisoformat("2026-12-01T16:00+08:00")
    f.endClock = "16:00"
    d = create_draft(Findings(items=[f]), s, None, images)
    allow_partial(d, s)
    assert not values(d, "BLOCK")
    h = values(d, "ITEM")[0].pendingTime
    assert h.startMinute == 900 and h.endMinute is None and h.minutes is None
    assert (h.localDate is None) == images
    d = patch(
        d,
        s,
        {"edits": [dict(index=1, minutes=10, reminderMinutes=10, endClock="15:10")]},
        "改成提前十分钟提醒我",
    )
    assert values(d, "ITEM")[0].pendingTime.endMinute is None
    assert values(d, "ITEM")[0].reminderMinutes == 10
    assert not values(d, "BLOCK")
    if not images:
        d = patch(
            d, s, {"edits": [dict(index=1, minutes=45, reminderMinutes=15)]}, "开45分钟，开始前15分钟提醒"
        )
        assert values(d, "BLOCK")[0].endAt.minute == 45


def test_correct_unused_bell_and_bind_only_other_courses_of_same_term(plan):
    from campus.dto import Semester, Period

    s = empty(plan)
    s.semesters = [
        Semester(
            id="t",
            name="本学期",
            week1Monday=date(2026, 11, 30),
            weekCount=16,
            timezone="Asia/Shanghai",
            periods=[Period(periodNo=1, startMinute=1255, endMinute=1300)],
        )
    ]

    def course(title, day):
        return Finding(
            kind="COURSE",
            title=title,
            evidence=title,
            weekday=day,
            startPeriod=1,
            endPeriod=2,
            weeks=[1, 2],
        )

    previous = preview(s, [course("离散数学", 2), course("概率论", 3)])
    saved = overlay(s, previous)
    saved.items[1].pendingCourses[0].semesterId = None
    d = preview(saved, [course("计算机网络", 4)])
    assert values(d, "ITEM")[0].pendingCourses[0].semesterId == "t"
    updated = patch(
        d,
        saved,
        {
            "calendar": {
                "periods": [
                    {"periodNo": 1, "start": "08:00", "end": "08:45"},
                    {"periodNo": 2, "start": "08:55", "end": "09:40"},
                ]
            }
        },
        "第1节8点，第二节8点55，各45分钟",
    )
    assert updated.calendar.week1Monday == date(2026, 11, 30) and updated.calendar.weekCount == 16
    assert len(saved.courseRules) == 0 and saved.semesters[0].periods[0].startMinute == 1255
    combined = overlay(saved, updated)
    assert {r.weekday for r in combined.courseRules} == {2, 4}
    assert combined.items[1].pendingCourses[0].semesterId is None
    assert len(initial_request(saved, updated, "test").snapshot.courseRules) == 2
    next_d = preview(combined, [course("人工智能", 5)])
    with pytest.raises(Failure, match="INVALID_DOMAIN"):
        patch(
            next_d,
            combined,
            {"calendar": {"periods": [{"periodNo": 1, "start": "08:05", "end": "08:45"}]}},
            "把第一节改到八点零五",
        )
