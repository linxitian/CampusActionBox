"""Incomplete imports, follow-up facts and calculation boundaries."""

from datetime import date, datetime
import json

import pytest

from campus.ai.drafts import create_draft, initial_request, overlay, refine, refine_context, values
from campus.ai.partial import allow_partial
from campus.ai.shapes import Finding, Findings, Part, Parts, Refinement, Three
from campus.boundary import Failure, validator
from campus.dto import AvailabilityRule, Draft, PlanRequest, Snapshot
from campus.scheduler.solver import solve
from campus.scheduler.timebox import course_blocks, lower, zone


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


def test_auto_plan_preserves_dated_pending_task_window_and_followup_date_edits(plan):
    s = empty(plan)
    tz = zone(s.preferences.timezone)
    s.horizonEnd = datetime.fromisoformat("2026-12-07T09:00:00+08:00")
    s.preferences.rules = [
        AvailabilityRule(
            weekday=day, localDate=None, startMinute=540, endMinute=1260, kind="AVAILABLE", weight=100, reason=""
        )
        for day in range(1, 8)
    ]
    d = preview(
        s,
        [
            Finding(
                kind="PROJECT",
                title="去图书馆学习",
                evidence="12月2日去图书馆学习",
                localDate=date(2026, 12, 2),
                location="图书馆",
                steps=[
                    Part(title="确定学习内容与资料", estimate=Three(o=10, m=15, p=20), minutes=15),
                    Part(
                        title="到图书馆学习",
                        estimate=Three(o=90, m=120, p=150),
                        minutes=120,
                        after=[1],
                    ),
                ],
            )
        ],
    )
    item = values(d, "ITEM")[0]
    assert item.pendingTime and item.pendingTime.localDate == date(2026, 12, 2)

    # Turning on autoPlan via chat converts pendingTime.localDate into a day-scoped execution window.
    planned = patch(d, s, {"edits": [{"index": 1, "autoPlan": True}]}, "帮我自动规划")
    ready = values(planned, "ITEM")[0]
    assert ready.pendingTime is None
    assert len(ready.executionWindows) == 1
    assert ready.executionWindows[0].startAt.astimezone(tz).date() == date(2026, 12, 2)
    sol = solve(initial_request(s, planned, "plan-dec2"))
    assert sol.operations and not sol.unscheduled
    assert all(o.block.startAt.astimezone(tz).date() == date(2026, 12, 2) for o in sol.operations)

    # Follow-up date-only edit moves the execution window; clock-only edit inherits that date.
    moved = patch(planned, s, {"edits": [{"index": 1, "localDate": "2026-12-03"}]}, "改到12月3日")
    moved_item = values(moved, "ITEM")[0]
    assert moved_item.executionWindows[0].startAt.astimezone(tz).date() == date(2026, 12, 3)
    clocked = patch(
        moved,
        s,
        {"edits": [{"index": 1, "startClock": "14:00", "endClock": "17:00"}]},
        "改成下午2点到5点",
    )
    win = values(clocked, "ITEM")[0].executionWindows[0]
    assert win.startAt.astimezone(tz).date() == date(2026, 12, 3)
    assert (win.startAt.astimezone(tz).hour, win.endAt.astimezone(tz).hour) == (14, 17)

    # Initial import with autoPlan=True also preserves an explicit date instead of drifting to today.
    direct = preview(
        s,
        [
            Finding(
                kind="FLEXIBLE",
                title="图书馆复习",
                evidence="12月2日图书馆复习，帮我自动规划",
                localDate=date(2026, 12, 2),
                minutes=60,
                autoPlan=True,
            )
        ],
    )
    direct_item = values(direct, "ITEM")[0]
    assert direct_item.pendingTime is None and len(direct_item.executionWindows) == 1
    direct_sol = solve(initial_request(s, direct, "direct-dec2"))
    assert direct_sol.operations and all(
        o.block.startAt.astimezone(tz).date() == date(2026, 12, 2) for o in direct_sol.operations
    )


def test_raw_text_auto_plan_extracts_bare_day_and_avoids_building_numbers(plan):
    from campus.dto import Item, PendingTime, SessionPolicy, UpsertItem

    s = empty(plan)
    tz = zone(s.preferences.timezone)
    s.horizonEnd = datetime.fromisoformat("2026-12-07T09:00:00+08:00")
    s.preferences.rules = [
        AvailabilityRule(
            weekday=day, localDate=None, startMinute=540, endMinute=1260, kind="AVAILABLE", weight=100, reason=""
        )
        for day in range(1, 8)
    ]

    def raw_draft(title: str) -> Draft:
        item = Item(
            id="raw1",
            kind="FLEXIBLE",
            title=title,
            description="",
            status="PENDING",
            location=None,
            relatedCourseId=None,
            deadlineAt=None,
            estimatedMinutes=None,
            remainingMinutes=None,
            priority=50,
            prioritySource="AUTO",
            importance=50,
            earliestStartAt=None,
            executionWindows=[],
            reminderMinutes=None,
            sessionPolicy=SessionPolicy(splittable=True, minMinutes=25, preferredMinutes=60, maxMinutes=120),
            pendingTime=PendingTime(localDate=None, startMinute=None, endMinute=None, minutes=None, relativeDay=None),
            revision=1,
        )
        return Draft(
            id="raw-d",
            baseRevision=s.revision,
            draftRevision=1,
            operations=[UpsertItem(op="UPSERT_ITEM", value=item, expectedRevision=None)],
            dependencies=[],
            dependencyReplaceItemIds=[],
            ambiguities=[],
            plan=None,
            summary="按原内容导入",
        )

    # Even if the model only returns autoPlan=True without localDate, bare "2号" resolves to Dec 2 (on Nov 30).
    d1 = patch(
        raw_draft("2号去图书馆学习"),
        s,
        {"edits": [{"index": 1, "location": "图书馆", "minutes": 60, "autoPlan": True}]},
        "结合原文补全并自动规划：2号去图书馆学习",
    )
    i1 = values(d1, "ITEM")[0]
    assert i1.pendingTime is None and i1.location == "图书馆" and len(i1.executionWindows) == 1
    assert i1.executionWindows[0].startAt.astimezone(tz).date() == date(2026, 12, 2)
    sol1 = solve(initial_request(s, d1, "raw-dec2"))
    assert sol1.operations and all(o.block.startAt.astimezone(tz).date() == date(2026, 12, 2) for o in sol1.operations)

    # Building numbers ("17号楼") must not turn into a date window.
    d2 = patch(
        raw_draft("去17号楼拿快递"),
        s,
        {"edits": [{"index": 1, "minutes": 30, "autoPlan": True}]},
        "结合原文补全并自动规划：去17号楼拿快递",
    )
    assert values(d2, "ITEM")[0].executionWindows == []

    # Deadline cues ("12月2日之前提交实验报告") become deadlineAt, not a single-day execution window.
    d3 = patch(
        raw_draft("12月2日之前提交实验报告"),
        s,
        {"edits": [{"index": 1, "minutes": 60, "autoPlan": True}]},
        "结合原文补全并自动规划：12月2日之前提交实验报告",
    )
    i3 = values(d3, "ITEM")[0]
    assert i3.executionWindows == [] and i3.deadlineAt and i3.deadlineAt.astimezone(tz).date() == date(2026, 12, 2)

    # startAt without endAt and without remainingMinutes on autoPlan becomes a day-start execution window.
    d4 = patch(
        raw_draft("2号下午2点去图书馆学习"),
        s,
        {"edits": [{"index": 1, "startAt": "2026-12-02T14:00:00+08:00", "autoPlan": True}]},
        "结合原文补全并自动规划：2号下午2点去图书馆学习",
    )
    i4 = values(d4, "ITEM")[0]
    assert len(i4.executionWindows) == 1 and i4.executionWindows[0].startAt.astimezone(tz).hour == 14


def test_refine_auto_plan_breakdown_keeps_realistic_step_total_when_no_explicit_duration(
    client, monkeypatch, plan
):
    from campus.dto import Item, PendingTime, SessionPolicy, UpsertItem

    s = empty(plan)
    tz = zone(s.preferences.timezone)
    s.horizonEnd = datetime.fromisoformat("2026-12-07T09:00:00+08:00")
    s.preferences.rules = [
        AvailabilityRule(
            weekday=day, localDate=None, startMinute=540, endMinute=1260, kind="AVAILABLE", weight=100, reason=""
        )
        for day in range(1, 8)
    ]
    item = Item(
        id="raw-lib",
        kind="FLEXIBLE",
        title="2号去图书馆学习",
        description="",
        status="PENDING",
        location=None,
        relatedCourseId=None,
        deadlineAt=None,
        estimatedMinutes=None,
        remainingMinutes=None,
        priority=50,
        prioritySource="AUTO",
        importance=50,
        earliestStartAt=None,
        executionWindows=[],
        reminderMinutes=None,
        sessionPolicy=SessionPolicy(splittable=True, minMinutes=25, preferredMinutes=60, maxMinutes=120),
        pendingTime=PendingTime(localDate=None, startMinute=None, endMinute=None, minutes=None, relativeDay=None),
        revision=1,
    )
    d = Draft(
        id="raw-d",
        baseRevision=s.revision,
        draftRevision=1,
        operations=[UpsertItem(op="UPSERT_ITEM", value=item, expectedRevision=None)],
        dependencies=[],
        dependencyReplaceItemIds=[],
        ambiguities=[],
        plan=None,
        summary="按原内容导入",
    )

    async def ask(schema, *args):
        if schema is Parts:
            assert args[1]["estimatedMinutes"] is None
            return Parts(
                steps=[
                    Part(title="准备资料", estimate=Three(o=15, m=20, p=25)),
                    Part(title="图书馆专注学习", estimate=Three(o=90, m=120, p=150), after=[1]),
                ]
            )
        return Refinement.model_validate({"edits": [{"index": 1, "location": "图书馆", "autoPlan": True}]})

    monkeypatch.setattr(client.app.state.model, "ask", ask)
    r = client.post(
        "/api/v1/ai/draft/refine",
        json={
            "requestId": "refine-raw-total",
            "draft": d.model_dump(mode="json", exclude_unset=True),
            "snapshot": s.model_dump(mode="json", exclude_unset=True),
            "instruction": "结合原文补全并自动规划：2号去图书馆学习",
        },
    )
    assert r.status_code == 200, r.text
    out = r.json()
    updated = [op["value"] for op in out["operations"] if op["op"] == "UPSERT_ITEM"][0]
    assert updated["estimatedMinutes"] == 140
    assert updated["location"] == "图书馆"
    assert not any("暂按 30 分钟" in n for n in out.get("notices") or [])
    blocks = [op["block"] for op in out["plan"]["operations"] if "block" in op]
    assert blocks and all(
        datetime.fromisoformat(b["startAt"]).astimezone(tz).date() == date(2026, 12, 2) for b in blocks
    )


def test_explicit_extension_past_default_9pm_cutoff_overrides_availability_and_weekly_protected(plan):
    from campus.ai import conversation
    from campus.dto import Interval

    s = empty(plan)
    tz = zone(s.preferences.timezone)
    s.horizonEnd = datetime.fromisoformat("2026-12-07T09:00:00+08:00")
    s.preferences.breakMinutes = 10
    s.preferences.rules = [
        r
        for day in range(1, 8)
        for r in (
            AvailabilityRule(
                weekday=day, localDate=None, startMinute=540, endMinute=1260, kind="AVAILABLE", weight=100, reason=""
            ),
            AvailabilityRule(
                weekday=day, localDate=None, startMinute=1080, endMinute=1140, kind="PROTECTED", weight=100, reason="晚餐"
            ),
        )
    ]
    d = preview(
        s,
        [
            Finding(
                kind="PROJECT",
                title="去图书馆学习",
                evidence="12月2日晚上去图书馆学习",
                location="图书馆",
                executionWindows=[
                    Interval(
                        startAt=datetime.fromisoformat("2026-12-02T19:00:00+08:00"),
                        endAt=datetime.fromisoformat("2026-12-02T21:00:00+08:00"),
                    )
                ],
                steps=[
                    Part(title="确定学习内容与资料", estimate=Three(o=10, m=13, p=16), minutes=13),
                    Part(title="到图书馆学习", estimate=Three(o=120, m=149, p=180), minutes=149, after=[1]),
                ],
                autoPlan=True,
            )
        ],
    )
    first_sol = solve(initial_request(s, d, "before-extend"))
    d.plan = first_sol
    assert sum(u.remainingMinutes for u in first_sol.unscheduled) > 0
    ctx = conversation.details(d, s)
    assert any(r["kind"] == "AVAILABLE" and r["end"] == "21:00" for r in ctx["scheduleRules"])
    assert any(r["kind"] == "PROTECTED" and r["start"] == "18:00" for r in ctx["scheduleRules"])
    assert ctx["pending"] and ctx["pending"][0]["step"] == 2

    # Case A: model emits overlapping executionWindows extending to 23:00 without temporary patch.
    via_window = patch(
        d,
        s,
        {
            "edits": [
                {
                    "index": 1,
                    "executionWindows": [
                        {"startAt": "2026-12-02T18:00:00+08:00", "endAt": "2026-12-02T23:00:00+08:00"},
                        {"startAt": "2026-12-02T21:00:00+08:00", "endAt": "2026-12-02T23:00:00+08:00"},
                    ],
                }
            ]
        },
        "待排的从9点往后延长即可",
    )
    item_a = values(via_window, "ITEM")[0]
    # Overlapping executionWindows are merged cleanly into one interval.
    assert len(item_a.executionWindows) == 1
    assert via_window.temporaryPreferences is not None
    sol_a = solve(initial_request(s, via_window, "after-window-extend"))
    assert sol_a.unscheduled == []
    # Merging step2 removes the extra mid-step break, so it starts in unlocked 18:00–19:00 and finishes cleanly in one block.
    assert any(o.block.startAt.astimezone(tz).hour == 18 for o in sol_a.operations)
    step2_a = [x for x in values(via_window, "STEP") if x.title == "到图书馆学习"][0]
    assert len([o for o in sol_a.operations if o.block.stepId == step2_a.id]) == 1

    # Case B: model emits only single-date temporary AVAILABLE rule (21:00-23:00) without touching edits.
    via_temp = patch(
        d,
        s,
        {
            "temporary": {
                "rules": [
                    {
                        "localDate": "2026-12-02",
                        "start": 1260,
                        "end": 1380,
                        "kind": "AVAILABLE",
                        "operation": "ADD",
                    }
                ]
            }
        },
        "待排的从9点往后延长即可",
    )
    item_b = values(via_temp, "ITEM")[0]
    assert item_b.executionWindows[0].endAt.astimezone(tz).hour == 23
    sol_b = solve(initial_request(s, via_temp, "after-temp-extend"))
    assert sol_b.unscheduled == []
    assert any(o.block.endAt.astimezone(tz).hour >= 21 for o in sol_b.operations)
    step2_b = [x for x in values(via_temp, "STEP") if x.title == "到图书馆学习"][0]
    assert len([o for o in sol_b.operations if o.block.stepId == step2_b.id]) == 1

    # Other days remain untouched: a weekly PROTECTED dinner on Dec 3 is still respected.
    dec3_item = preview(
        s,
        [
            Finding(
                kind="FLEXIBLE",
                title="普通复习",
                evidence="12月3日复习",
                localDate=date(2026, 12, 3),
                minutes=60,
                autoPlan=True,
            )
        ],
    )
    assert dec3_item.temporaryPreferences is None
    sol3 = solve(initial_request(s, dec3_item, "dec3-normal"))
    assert all(
        not (
            o.block.startAt.astimezone(tz).hour == 18
            or o.block.endAt.astimezone(tz).hour > 21
            or (o.block.endAt.astimezone(tz).hour == 21 and o.block.endAt.astimezone(tz).minute > 0)
        )
        for o in sol3.operations
    )


def test_refine_unsplittable_propagates_and_raises_session_cap(plan):
    from campus.dto import Interval

    s = empty(plan)
    s.horizonEnd = datetime.fromisoformat("2026-12-07T09:00:00+08:00")
    s.preferences.breakMinutes = 10
    s.preferences.rules = [
        AvailabilityRule(
            weekday=day, localDate=None, startMinute=540, endMinute=1380, kind="AVAILABLE", weight=100, reason=""
        )
        for day in range(1, 8)
    ]
    d = preview(
        s,
        [
            Finding(
                kind="PROJECT",
                title="去图书馆学习",
                evidence="12月2日晚上去图书馆学习",
                executionWindows=[
                    Interval(
                        startAt=datetime.fromisoformat("2026-12-02T19:00:00+08:00"),
                        endAt=datetime.fromisoformat("2026-12-02T23:00:00+08:00"),
                    )
                ],
                steps=[
                    Part(title="确定学习内容与资料", estimate=Three(o=10, m=13, p=16), minutes=13),
                    Part(title="到图书馆学习", estimate=Three(o=120, m=149, p=180), minutes=149, after=[1]),
                ],
                autoPlan=True,
            )
        ],
    )
    # Item-level splittable=False propagates to steps and raises maxMinutes to fit 149m in one block.
    merged_item = patch(d, s, {"edits": [{"index": 1, "splittable": False}]}, "内容相同的合并到一起不要分段")
    step2 = [x for x in values(merged_item, "STEP") if x.title == "到图书馆学习"][0]
    assert step2.sessionPolicy.splittable is False
    assert step2.sessionPolicy.maxMinutes == 149
    sol = solve(initial_request(s, merged_item, "merge-item"))
    assert sol.unscheduled == []
    assert len([o for o in sol.operations if o.block.stepId == step2.id]) == 1

    # Step-level stepEdits UPDATE with splittable=False also raises maxMinutes automatically.
    merged_step = patch(
        d,
        s,
        {"stepEdits": [{"index": 1, "step": 2, "action": "UPDATE", "splittable": False}]},
        "第二步不要分段",
    )
    step2_b = [x for x in values(merged_step, "STEP") if x.title == "到图书馆学习"][0]
    assert step2_b.sessionPolicy.splittable is False
    assert step2_b.sessionPolicy.maxMinutes == 149
    sol_b = solve(initial_request(s, merged_step, "merge-step"))
    assert sol_b.unscheduled == []
    assert len([o for o in sol_b.operations if o.block.stepId == step2_b.id]) == 1


def test_fill_missing_task_budget_respects_existing_work_and_explicit_override(plan):
    s = empty(plan)
    d = preview(
        s,
        [
            Finding(kind="FLEXIBLE", title="写报告", evidence="写报告用 90 分钟", minutes=90),
            Finding(kind="FLEXIBLE", title="打印资料", evidence="打印资料"),
        ],
    )
    batch = {"scope": "TASKS", "minutes": 30}
    after = patch(d, s, {"batch": batch}, "所有没填用时的任务都补成30分钟")
    assert [(i.estimatedMinutes, i.remainingMinutes) for i in values(after, "ITEM")] == [
        (90, 90),
        (30, 30),
    ]
    assert [i.estimatedMinutes for i in values(d, "ITEM")] == [90, None]
    replaced = patch(after, s, {"batch": dict(batch, onlyMissing=False)}, "所有任务统一改成30分钟")
    assert [i.estimatedMinutes for i in values(replaced, "ITEM")] == [30, 30]


def test_fill_missing_course_reminder_keeps_zero_and_disabled(plan):
    s = empty(plan)
    d = preview(
        s,
        [
            Finding(
                kind="COURSE",
                title=name,
                evidence=name,
                weekday=index,
                startPeriod=1,
                endPeriod=1,
                reminderMinutes=lead,
            )
            for index, (name, lead) in enumerate([("代数", 0), ("历史", None), ("英语", -1)], 1)
        ],
    )
    change = {"allCourses": {"onlyMissing": True, "reminderMinutes": 15}}
    after = patch(d, s, change, "所有没填提醒的课程统一提前15分钟提醒")
    assert [i.reminderMinutes for i in values(after, "ITEM")] == [0, 15, -1]
