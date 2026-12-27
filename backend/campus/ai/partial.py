"""Keep date-only appointments importable without silently making up a clock."""

from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from ..dto import Block, Draft, Interval, Item, PendingTime, Snapshot, UpsertBlock, UpsertItem
from ..scheduler.timebox import check, exact, local, zone
from .semantics import _explicit_dates, date_clause, relative_day, uid
from .shapes import Edit, Finding
from .time_evidence import (
    DEADLINE_CUE,
    clock_range,
)


def source_text(item: Item) -> str:
    if item.description and item.title in item.description:
        return item.description
    return f"{item.title}\n{item.description}".strip()


RELATIVE_DAY = re.compile(
    r"大后天|后天|今天|今晚|今日|明天|明晚|明早|明日|月底|月末|本月结束|"
    r"(?:\d{1,3}|[一二两三四五六七八九十])天后|(?:本|这|下下?)?(?:周|星期)[一二三四五六日天]"
)


def minute(clock: str | None, stamp: datetime | None, tz) -> int | None:
    if clock:
        h, m = clock.split(":")
        return 60 * int(h) + int(m)
    if stamp:
        v = stamp.astimezone(tz)
        return v.hour * 60 + v.minute
    return None


def time_point(item: Item) -> datetime | None:
    """An exact local clock, independent of whether the item reserves an interval."""
    h = item.pendingTime
    if (
        item.kind == "FIXED"
        and h
        and h.localDate
        and not h.relativeDay
        and h.startMinute is not None
        and h.endMinute is None
        and h.minutes is None
    ):
        return datetime.combine(h.localDate, time(*divmod(h.startMinute, 60)))
    return None


def pending_window(hint: PendingTime | None, tz) -> Interval | None:
    if not hint or not hint.localDate:
        return None
    start_minute = hint.startMinute if hint.startMinute is not None else 0
    if hint.endMinute is not None:
        if hint.startMinute is not None and hint.endMinute < hint.startMinute:
            end_day, end_minute = hint.localDate + timedelta(days=1), hint.endMinute
        elif hint.endMinute > start_minute:
            end_day, end_minute = hint.localDate, hint.endMinute
        else:
            start_minute, end_day, end_minute = 0, hint.localDate + timedelta(days=1), 0
    else:
        end_day, end_minute = hint.localDate + timedelta(days=1), 0
    return Interval(
        startAt=exact(local(hint.localDate, start_minute, tz), tz),
        endAt=exact(local(end_day, end_minute, tz), tz),
    )


def text_hint(text: str, today: date) -> tuple[PendingTime | None, bool]:
    """Extract an unambiguous single-date hint from raw text (and whether it is a deadline cue)."""
    raw = text.strip()
    if not raw:
        return None, False
    dates = _explicit_dates(raw, today)
    day = next(iter(dates)) if len(dates) == 1 else (relative_day(raw, today) if not dates else None)
    if not day:
        return None, False
    start_min, end_min = clock_range(raw)
    hint = PendingTime(
        localDate=day,
        startMinute=start_min if start_min != 1440 else 0,
        endMinute=end_min if end_min != 1440 else None,
        minutes=None,
        relativeDay=None,
    )
    return hint, bool(DEADLINE_CUE.search(raw))


def activate_pending(
    item: Item,
    tz,
    today: date | None = None,
    deadline: datetime | None = None,
    earliest: datetime | None = None,
) -> None:
    hint = item.pendingTime
    if not hint:
        return
    is_deadline = False
    if (
        not hint.localDate
        and today
        and not item.executionWindows
        and not item.deadlineAt
        and not item.earliestStartAt
    ):
        raw = source_text(item)
        inferred, is_deadline = text_hint(raw, today)
        if inferred:
            hint = inferred
    if is_deadline and hint.localDate and not item.deadlineAt and not deadline:
        due_min = (
            hint.endMinute
            if hint.endMinute is not None
            else hint.startMinute
            if hint.startMinute is not None
            else 23 * 60 + 59
        )
        item.deadlineAt = exact(local(hint.localDate, min(due_min, 23 * 60 + 59), tz), tz)
    elif not item.executionWindows:
        window = pending_window(hint, tz)
        if (
            window
            and (not deadline or window.startAt < deadline)
            and (not earliest or earliest < window.endAt)
        ):
            item.executionWindows = [window]
    if not item.estimatedMinutes and hint.minutes:
        item.estimatedMinutes = item.remainingMinutes = hint.minutes
    item.pendingTime = None


def facts(f: Finding, s: Snapshot, ref: datetime | None, images: bool) -> PendingTime:
    tz = zone(s.preferences.timezone)
    anchor = ref or f.publishedAt or (None if images else s.now)
    day = (anchor or s.now).astimezone(tz).date()
    evidence = date_clause(f.evidence, f.originalTitle or f.title, f.kind)
    dates = _explicit_dates(evidence, day)
    rel = RELATIVE_DAY.search(evidence)
    unresolved = not anchor and rel and not dates
    date_value = f.startAt.astimezone(tz).date() if f.startAt else f.localDate
    if unresolved:
        date_value = None
    elif not date_value:
        date_value = next(iter(dates)) if len(dates) == 1 else relative_day(evidence, day)
    return PendingTime(
        localDate=date_value,
        relativeDay=rel[0] if unresolved else None,
        startMinute=minute(f.startClock, f.startAt, tz),
        endMinute=minute(f.endClock, f.endAt, tz),
        minutes=f.minutes if f.minutes and f.minutes <= 1440 else None,
    )


def _old_hint(d: Draft, item: Item, s: Snapshot) -> PendingTime:
    raw = next(
        (
            q.proposedValue
            for q in d.ambiguities
            if q.targetId == item.id and q.field == "endAt" and q.proposedValue
        ),
        None,
    )
    try:
        source = datetime.fromisoformat(raw) if raw else None
        when = source.astimezone(zone(s.preferences.timezone)) if source and source.tzinfo else None
    except (ValueError, OverflowError):
        when = None
    return PendingTime(
        localDate=when.date() if when else None,
        startMinute=when.hour * 60 + when.minute if when else None,
        endMinute=None,
        minutes=None,
        relativeDay=None,
    )


def _update_hint(hint: PendingTime, e: Edit | None, published: datetime | None, tz: ZoneInfo) -> None:
    if published and hint.relativeDay:
        hint.localDate = relative_day(hint.relativeDay, published.astimezone(tz).date())
        hint.relativeDay = None
    if e:
        if e.startAt or e.localDate:
            hint.localDate = e.startAt.astimezone(tz).date() if e.startAt else e.localDate
            hint.relativeDay = None
        if e.startAt or e.startClock:
            hint.startMinute = minute(e.startClock, e.startAt, tz)
        if e.minutes:
            check(e.minutes <= 1440, "请为较长活动提供完整的起止日期和时间。")
            hint.minutes, hint.endMinute = e.minutes, None
        if e.endAt or e.endClock:
            hint.endMinute = minute(e.endClock, e.endAt, tz)
            hint.minutes = None
    if (
        hint.startMinute is None
        and hint.endMinute is not None
        and hint.minutes
        and hint.minutes <= hint.endMinute
    ):
        hint.startMinute = hint.endMinute - hint.minutes


def _interval_end(hint: PendingTime, e: Edit | None, start: datetime, tz: ZoneInfo) -> datetime | None:
    if e and e.endAt:
        return e.endAt
    if hint.endMinute is not None:
        day = hint.localDate + timedelta(days=int(hint.endMinute < hint.startMinute))
        return exact(local(day, hint.endMinute, tz), tz)
    if hint.minutes:
        return start + timedelta(minutes=hint.minutes)
    return None


def resolve_time(
    d: Draft, item: Item, s: Snapshot, e: Edit | None = None, published: datetime | None = None
):
    tz = zone(s.preferences.timezone)
    block = next(
        (o.value for o in d.operations if isinstance(o, UpsertBlock) and o.value.itemId == item.id), None
    )
    if block:
        if not e:
            return
        duration = int((block.endAt - block.startAt).total_seconds() / 60)
        hint = PendingTime(
            localDate=block.startAt.astimezone(tz).date(),
            startMinute=minute(None, block.startAt, tz),
            endMinute=None,
            minutes=duration if 0 < duration <= 1440 else None,
            relativeDay=None,
        )
    else:
        hint = item.pendingTime or _old_hint(d, item, s)
    _update_hint(hint, e, published, tz)
    if hint.localDate is None or hint.startMinute is None:
        check(block is None, "请核对开始日期和时间。")
        item.pendingTime = hint
        return
    start = exact(local(hint.localDate, hint.startMinute, tz), tz)
    end = _interval_end(hint, e, start, tz)
    if end is None:
        # A point in time is useful even without a duration. It is not an interval.
        item.pendingTime = hint
        return
    if not e and (end <= s.now or start >= end):
        item.pendingTime = hint
        return
    check(start < end and end > s.now, "结束应晚于开始，且安排不能已经结束。")
    if not block:
        block = Block(
            id=uid(),
            itemId=item.id,
            stepId=None,
            startAt=start,
            endAt=end,
            mobility="IMMUTABLE",
            source="AI",
            status="ACTIVE",
            revision=1,
        )
        d.operations.append(UpsertBlock(op="UPSERT_BLOCK", value=block, expectedRevision=None))
    else:
        block.startAt, block.endAt = start, end
    item.pendingTime = None
    d.ambiguities = [
        q for q in d.ambiguities if q.targetId != item.id or q.field not in ("startAt", "endAt")
    ]


def _partial_appointment(d: Draft, i: Item, s: Snapshot, published: datetime | None) -> None:
    expired = next(
        (
            o
            for o in d.operations
            if isinstance(o, UpsertBlock)
            and o.value.itemId == i.id
            and o.expectedRevision is None
            and o.value.endAt <= s.now
        ),
        None,
    )
    if expired:
        b = expired.value
        tz = zone(s.preferences.timezone)
        i.pendingTime = PendingTime(
            localDate=b.startAt.astimezone(tz).date(),
            startMinute=minute(None, b.startAt, tz),
            endMinute=minute(None, b.endAt, tz),
            minutes=None,
            relativeDay=None,
        )
        d.operations.remove(expired)
    resolve_time(d, i, s, published=published)
    if i.pendingTime:
        d.ambiguities = [
            q for q in d.ambiguities if q.targetId != i.id or q.field not in ("startAt", "endAt")
        ]


def _partial_task(d: Draft, i: Item, s: Snapshot) -> None:
    if not i.estimatedMinutes:
        if not i.pendingTime:
            i.estimatedMinutes = i.remainingMinutes = min(s.preferences.preferredSessionMinutes, 30)
            d.notices = [
                *(d.notices or []),
                f"「{i.title}」暂按 {i.estimatedMinutes} 分钟规划，可调整。",
            ]
        d.ambiguities = [q for q in d.ambiguities if q.targetId != i.id or q.field != "estimatedMinutes"]
    for q in d.ambiguities:
        if q.targetId == i.id and q.field == "deadlineAt" and not i.deadlineAt:
            q.blocking = False


def allow_partial(d: Draft, s: Snapshot, published: datetime | None = None):
    """Run only for a user-facing import preview, never weaken edits to existing appointments."""
    for op in list(d.operations):
        if not isinstance(op, UpsertItem):
            continue
        i = op.value
        old = next((x for x in s.items if x.id == i.id), None)
        if old and not old.pendingTime and not old.pendingCourses:
            continue
        if i.kind == "FIXED":
            _partial_appointment(d, i, s, published)
        elif i.kind in ("FLEXIBLE", "PROJECT"):
            _partial_task(d, i, s)
        for q in d.ambiguities:
            if q.targetId == i.id and q.field in ("review", "duplicate"):
                q.blocking = False
