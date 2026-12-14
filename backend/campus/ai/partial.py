"""Keep date-only appointments importable without silently making up a clock."""

from __future__ import annotations

import re
from datetime import datetime, timedelta

from ..dto import Block, Draft, Item, PendingTime, Snapshot, UpsertBlock, UpsertItem
from ..scheduler.timebox import check, exact, local, zone
from .semantics import _explicit_dates, relative_day, uid, fixed_time_evidence, date_clause
from .shapes import Edit, Finding

_RELATIVE = re.compile(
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


def facts(f: Finding, s: Snapshot, ref: datetime | None, images: bool) -> PendingTime:
    tz = zone(s.preferences.timezone)
    anchor = ref or f.publishedAt or (None if images else s.now)
    day = (anchor or s.now).astimezone(tz).date()
    evidence = date_clause(f.evidence, f.originalTitle or f.title, f.kind)
    dates = _explicit_dates(evidence, day)
    rel = _RELATIVE.search(evidence)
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
    if hint.localDate is None or hint.startMinute is None:
        check(block is None, "请核对开始日期和时间。")
        item.pendingTime = hint
        return
    start = exact(local(hint.localDate, hint.startMinute, tz), tz)
    if e and e.endAt:
        end = e.endAt
    elif hint.endMinute is not None:
        end_day = hint.localDate + timedelta(days=int(hint.endMinute < hint.startMinute))
        end = exact(local(end_day, hint.endMinute, tz), tz)
    elif hint.minutes:
        end = start + timedelta(minutes=hint.minutes)
    else:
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
        if i.kind in ("FLEXIBLE", "PROJECT"):
            if i.pendingTime and not i.estimatedMinutes:
                d.ambiguities = [
                    q for q in d.ambiguities if q.targetId != i.id or q.field != "estimatedMinutes"
                ]
            elif not i.estimatedMinutes:
                i.estimatedMinutes = i.remainingMinutes = min(s.preferences.preferredSessionMinutes, 30)
                d.notices = [
                    *(d.notices or []),
                    f"「{i.title}」暂按 {i.estimatedMinutes} 分钟规划，可调整。",
                ]
                d.ambiguities = [
                    q for q in d.ambiguities if q.targetId != i.id or q.field != "estimatedMinutes"
                ]
            for q in d.ambiguities:
                if q.targetId == i.id and q.field == "deadlineAt" and not i.deadlineAt:
                    q.blocking = False
        for q in d.ambiguities:
            if q.targetId == i.id and q.field in ("review", "duplicate"):
                q.blocking = False


def normalize_edit_time(
    e: Edit, item: Item, instruction: str, items: list[Item], s: Snapshot, d: Draft
) -> Edit:
    """Anchor a date to its own clause, never to another item's date in the preview."""
    if item.kind == "FIXED" and e.reminderMinutes is not None:
        clock_range, length = fixed_time_evidence(instruction)
        e = e.model_copy(deep=True)
        if not length:
            e.minutes = None
            if not clock_range and not re.search(r"结束|持续|开到|截止|到\s*\d", instruction):
                e.endClock = e.endAt = None
    if item.kind == "COURSE" or not (
        e.startAt or e.endAt or e.deadlineAt or e.earliestStartAt or e.localDate
    ):
        return e
    tz = zone(s.preferences.timezone)
    today = s.now.astimezone(tz).date()
    clauses = [c.strip() for c in re.split(r"[。！？；;\n]", instruction) if c.strip()]
    matching = [
        c
        for c in clauses
        if item.title in c
        and not any(
            other.title in c for other in items if other.id != item.id and other.title != item.title
        )
    ]
    proof = e.evidence if e.evidence and e.evidence in instruction else ""
    if len(matching) == 1:
        proof = matching[0]
    elif not proof and len(items) == 1:
        proof = instruction
    elif not proof and e.deadlineAt:
        deadlines = [c for c in clauses if re.search("截止|之前|提交|交表", c)]
        if len(deadlines) == 1:
            proof = deadlines[0]
    proof = date_clause(proof, item.title, item.kind)
    days = {relative_day(m[0], today) for m in _RELATIVE.finditer(proof)}
    days.discard(None)
    dates = _explicit_dates(proof, today)
    day = (
        next(iter(dates))
        if len(dates) == 1
        else next(iter(days))
        if len(days) == 1 and not dates
        else None
    )
    updated = e.model_copy(deep=True)
    if day:
        if e.localDate:
            updated.localDate = day
        for field in ("deadlineAt", "earliestStartAt", "startAt", "endAt"):
            stamp = getattr(e, field)
            if stamp:
                wall = stamp.astimezone(tz)
                anchor = e.startAt.astimezone(tz) if field == "endAt" and e.startAt else wall
                setattr(updated, field, wall + (day - anchor.date()))
    elif item.kind == "FIXED" and not dates and not days and not e.localDate:
        # A clock-only change inherits its own meeting date, including a date
        # the user supplied before this turn. A missing date stays missing.
        existing = next(
            (o.value for o in d.operations if isinstance(o, UpsertBlock) and o.value.itemId == item.id),
            None,
        )
        old_day = (
            existing.startAt.astimezone(tz).date()
            if existing
            else item.pendingTime.localDate
            if item.pendingTime
            else None
        )
        if proof and not re.search(r"\d{1,2}[月./-]\d{1,2}|次日|跨天|次晨", proof):
            for field, clock in (("startAt", "startClock"), ("endAt", "endClock")):
                stamp = getattr(e, field)
                if not stamp:
                    continue
                wall = stamp.astimezone(tz)
                if old_day:
                    setattr(updated, field, wall + (old_day - wall.date()))
                else:
                    setattr(updated, field, None)
                    setattr(updated, clock, wall.strftime("%H:%M"))
    return updated
