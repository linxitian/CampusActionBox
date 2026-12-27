"""Translate changes of date, clock and duration into time points or execution windows."""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from ..dto import Draft, Interval, Item, PendingTime, Snapshot, UpsertBlock, UpsertStep
from ..scheduler.timebox import check, exact, local, zone
from .draft_windows import WindowChanges
from .partial import RELATIVE_DAY, activate_pending, minute, pending_window, resolve_time, source_text
from .semantics import _explicit_dates, date_clause, relative_day
from .shapes import Edit
from .time_evidence import CLOCK, ActionClock, action_clock, duration_only, fixed_time_evidence


def recover_action_start(previous: Draft, item: Item, e: Edit, instruction: str, s: Snapshot) -> None:
    """Repair a pre-fix, unconfirmed one-action draft when the user supplies its duration."""
    history = previous.conversation or []
    if not (
        e.minutes
        and not e.step
        and item.kind == "FLEXIBLE"
        and item.deadlineAt
        and not (item.earliestStartAt or item.executionWindows or item.pendingTime)
        and len(previous.operations) == 1
        and previous.operations[0].expectedRevision is None
        and not previous.wholePlan
        and history
        and previous.draftRevision == len(history)
    ):
        return
    # Do not reinterpret a manual correction, a different deadline or a later time instruction.
    if not all(duration_only(line) for line in [t.user for t in history[1:]] + [instruction]):
        return
    clock = action_clock(history[0].user)
    wall = item.deadlineAt.astimezone(zone(s.preferences.timezone))
    if (
        not clock
        or clock.deadline
        or clock.minute_of_day != wall.hour * 60 + wall.minute
        or wall <= s.now
    ):
        return
    # Use the original resolved date, even when the draft was reopened on another day.
    item.kind = "FIXED"
    item.deadlineAt = item.estimatedMinutes = item.remainingMinutes = None
    item.pendingTime = PendingTime(
        localDate=wall.date(),
        startMinute=clock.minute_of_day,
        endMinute=None,
        minutes=None,
        relativeDay=None,
    )


def _as_deadline(
    e: Edit,
    item: Item,
    day: date,
    minute_of_day: int,
    tz: ZoneInfo,
    timing: ActionClock,
    block: UpsertBlock | None,
    d: Draft,
    stored: bool,
) -> None:
    check(
        not stored and (not block or block.expectedRevision is None),
        "已有固定日程不能直接改为截止任务，请先核对原日程。",
    )
    old_minutes = item.pendingTime.minutes if item.pendingTime else None
    if block:
        old_minutes = int((block.value.endAt - block.value.startAt).total_seconds() // 60)
        d.operations.remove(block)
    item.kind = "FLEXIBLE"
    item.pendingTime = None
    item.estimatedMinutes = item.remainingMinutes = timing.duration or old_minutes or e.minutes
    e.deadlineAt = exact(local(day, minute_of_day, tz), tz)
    e.startAt = e.startClock = e.localDate = e.endAt = e.endClock = None
    e.earliestStartAt = e.executionWindows = e.minutes = None
    e.autoPlan = True


def _as_point(
    e: Edit,
    item: Item,
    day: date | None,
    minute_of_day: int,
    proof: str,
    timing: ActionClock,
    stored: bool,
) -> bool:
    if not item.pendingTime:
        if stored or not re.search(
            r"准时|整交|定点|固定|按时交|不要提前|不是截止|改回|点交|点提交", proof
        ):
            return False
        # Never retain the old deadline on a fixed block that starts at that instant.
        item.kind = "FIXED"
        e.minutes = timing.duration or e.minutes or item.estimatedMinutes
        item.deadlineAt = item.earliestStartAt = None
        item.executionWindows = []
        item.estimatedMinutes = item.remainingMinutes = None
    elif timing.duration:
        e.minutes = timing.duration
    elif not fixed_time_evidence(CLOCK.sub("", proof))[1]:
        e.minutes = None
    e.deadlineAt = e.earliestStartAt = e.executionWindows = None
    e.startAt = e.endAt = e.endClock = e.autoPlan = None
    e.localDate = day
    e.startClock = "%02d:%02d" % divmod(minute_of_day, 60)
    return True


def _change_time_role(e: Edit, item: Item, proof: str, day: date | None, s: Snapshot, d: Draft) -> bool:
    """An explicit correction may change the time role of one *new* simple action."""
    if (
        item.kind not in ("FIXED", "FLEXIBLE")
        or e.step
        or e.replaceSteps
        or e.remove
        or any(isinstance(op, UpsertStep) and op.value.itemId == item.id for op in d.operations)
        or any(x.itemId == item.id for x in s.steps)
    ):
        return False
    timing = action_clock(proof, item.title, follow_up=True)
    if not timing:
        return False
    stored = any(i.id == item.id for i in s.items)
    block = next(
        (op for op in d.operations if isinstance(op, UpsertBlock) and op.value.itemId == item.id),
        None,
    )
    tz = zone(s.preferences.timezone)
    prior = block.value.startAt if block else item.deadlineAt
    if not day and prior:
        day = prior.astimezone(tz).date()
    if not day and item.pendingTime:
        day = item.pendingTime.localDate
    minute_of_day = timing.minute_of_day
    if (
        prior
        and minute_of_day < 720
        and prior.astimezone(tz).hour == minute_of_day // 60 + 12
        and not re.search(r"上午|早晨|早上|明早|凌晨|中午|下午|晚上|今晚|明晚|傍晚|(?<!\d)0\d", proof)
    ):
        # “下午四点前” → “改回四点整” inherits the period from the current draft.
        minute_of_day += 720
    if timing.deadline:
        if item.kind != "FIXED" or not day:
            return False
        _as_deadline(e, item, day, minute_of_day, tz, timing, block, d, stored)
    elif item.kind != "FLEXIBLE" or not _as_point(e, item, day, minute_of_day, proof, timing, stored):
        return False
    # Only the mutually exclusive timing fields are implicit in this switch.
    e.clear = [k for k in e.clear if k not in ("deadlineAt", "earliestStartAt", "executionWindows")]
    return True


def notice_input(item: Item, instruction: str, count: int) -> tuple[str, date | None]:
    """Extract the original text and date once for clock edits and delayed auto-planning."""
    if count != 1 or not item.pendingTime or "原文" not in instruction:
        return instruction, None
    source = source_text(item)[:1500]
    if not source or not instruction.endswith(source):
        return instruction, None
    prefix = instruction[: -len(source)]
    if "原文" not in prefix:
        return instruction, None
    reference = re.search(r"(?:通知发布|原文记录)时间[：:]\s*(\d{4}-\d\d-\d\d)", prefix)
    if not reference:
        return source, None
    try:
        return source, date.fromisoformat(reference[1])
    except ValueError:
        return source, None


def _limit_time_changes(e: Edit, item: Item, instruction: str, s: Snapshot) -> Edit:
    if e.minutes and duration_only(instruction):
        return Edit(index=e.index, step=e.step, minutes=e.minutes)
    if (
        (item.kind == "FIXED" or item.pendingTime)
        and e.minutes
        and not (
            CLOCK.search(instruction)
            or RELATIVE_DAY.search(instruction)
            or _explicit_dates(instruction, s.now.date())
            or re.search(r"改到|改至|挪到|推迟|提前|顺延|延后|往[前后]", instruction)
        )
    ):
        # Recompute the end from the saved start. A duration alone cannot move the event.
        e = e.model_copy(deep=True)
        e.localDate = e.startAt = e.endAt = e.startClock = e.endClock = None
        e.deadlineAt = e.earliestStartAt = e.executionWindows = None
    if item.kind == "FIXED" and e.reminderMinutes is not None:
        clock_range, length = fixed_time_evidence(instruction)
        e = e.model_copy(deep=True)
        if not length:
            e.minutes = None
            if not clock_range and not re.search(r"结束|持续|开到|截止|到\s*\d", instruction):
                e.endClock = e.endAt = None
    return e


def _edit_clause(e: Edit, item: Item, instruction: str, items: list[Item]) -> str:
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
    return date_clause(proof, item.title, item.kind)


def _shift_edit(e: Edit, updated: Edit, day: date, tz: ZoneInfo) -> None:
    if e.localDate:
        updated.localDate = day
    if e.executionWindows and not e.deadlineAt:
        # A date change may arrive as a window with a stale date from the prior turn.
        starts = {window.startAt.astimezone(tz).date() for window in e.executionWindows}
        if len(starts) == 1:
            shift = day - next(iter(starts))
            for window in updated.executionWindows:
                window.startAt = window.startAt.astimezone(tz) + shift
                window.endAt = window.endAt.astimezone(tz) + shift
    for field in ("deadlineAt", "earliestStartAt", "startAt", "endAt"):
        stamp = getattr(e, field)
        if stamp:
            wall = stamp.astimezone(tz)
            anchor = e.startAt.astimezone(tz) if field == "endAt" and e.startAt else wall
            setattr(updated, field, wall + (day - anchor.date()))


def _inherit_day(d: Draft, item: Item, proof: str, e: Edit, updated: Edit, tz: ZoneInfo) -> None:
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


def normalize_edit_time(
    e: Edit,
    item: Item,
    instruction: str,
    items: list[Item],
    s: Snapshot,
    d: Draft,
    reference: date | None = None,
) -> Edit:
    """Anchor a date to its own clause, never to another item's date in the preview."""
    e = _limit_time_changes(e, item, instruction, s)
    if item.kind == "COURSE" or not (
        e.startAt
        or e.endAt
        or e.deadlineAt
        or e.earliestStartAt
        or e.localDate
        or e.startClock
        or e.executionWindows
        or e.autoPlan
    ):
        return e
    tz = zone(s.preferences.timezone)
    today = reference or s.now.astimezone(tz).date()
    proof = _edit_clause(e, item, instruction, items)
    days = {relative_day(m[0], today) for m in RELATIVE_DAY.finditer(proof)}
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
    if (day or not (dates or days)) and _change_time_role(updated, item, proof, day, s, d):
        return updated
    if day:
        _shift_edit(e, updated, day, tz)
    elif item.kind == "FIXED" and not dates and not days and not e.localDate:
        _inherit_day(d, item, proof, e, updated, tz)
    return updated


def _explicit_window(item: Item, edit: Edit, tz: ZoneInfo) -> Interval:
    if edit.endAt:
        win = Interval(startAt=edit.startAt, endAt=edit.endAt)
    elif item.remainingMinutes and not edit.autoPlan:
        win = Interval(
            startAt=edit.startAt,
            endAt=edit.startAt + timedelta(minutes=item.remainingMinutes),
        )
    else:
        wall = edit.startAt.astimezone(tz)
        win = pending_window(
            PendingTime(
                localDate=wall.date(),
                startMinute=wall.hour * 60 + wall.minute,
                endMinute=None,
                minutes=None,
                relativeDay=None,
            ),
            tz,
        )
        check(win, "请补充任务执行时间。")
    return win


def _clock_window(item: Item, edit: Edit, tz: ZoneInfo) -> Interval | None:
    base = (
        item.pendingTime.model_copy(deep=True)
        if item.pendingTime
        else PendingTime(
            localDate=None,
            startMinute=None,
            endMinute=None,
            minutes=None,
            relativeDay=None,
        )
    )
    if edit.localDate:
        base.localDate = edit.localDate
        base.relativeDay = None
    elif not base.localDate and len(item.executionWindows or []) == 1:
        existing = item.executionWindows[0]
        start = existing.startAt.astimezone(tz)
        last = (existing.endAt - timedelta(seconds=1)).astimezone(tz)
        if start.date() == last.date():
            base.localDate = start.date()
    if edit.startClock:
        base.startMinute = minute(edit.startClock, None, tz)
    if edit.endClock:
        base.endMinute = minute(edit.endClock, None, tz)
    if item.pendingTime and not edit.autoPlan:
        item.pendingTime = base
        return None
    window = pending_window(base, tz)
    check(window, "请补充任务执行时间。")
    return window


def _as_appointment(
    draft: Draft, snapshot: Snapshot, item: Item, edit: Edit, published: datetime | None
) -> None:
    resolve_time(draft, item, snapshot, edit, published)
    hint = item.pendingTime
    if not hint or (
        hint.startMinute is not None
        and (hint.localDate or not any(old.id == item.id for old in snapshot.items))
    ):
        item.kind = "FIXED"
        item.estimatedMinutes = item.remainingMinutes = None


def apply_item_time(
    draft: Draft,
    snapshot: Snapshot,
    item: Item,
    edit: Edit,
    has_steps: bool,
    published: datetime | None,
    changes: WindowChanges,
) -> None:
    if item.kind == "COURSE":
        return
    tz = zone(snapshot.preferences.timezone)
    precise = edit.startAt or edit.endAt or edit.localDate or edit.startClock or edit.endClock
    if edit.executionWindows and item.kind in ("FLEXIBLE", "PROJECT"):
        # A duplicate localDate/startClock must not broaden a bounded interval to midnight.
        precise = None
    dated_note = (
        item.kind == "FLEXIBLE"
        and item.pendingTime
        and not has_steps
        and not edit.autoPlan
        and not (edit.deadlineAt or edit.earliestStartAt or edit.executionWindows)
    )
    if dated_note and edit.minutes and edit.minutes <= 1440 and not precise:
        item.pendingTime.minutes = edit.minutes
    finishing_point = dated_note and item.pendingTime.startMinute is not None and edit.minutes
    if item.kind == "FIXED":
        if precise or edit.minutes:
            resolve_time(draft, item, snapshot, edit, published)
        return
    if dated_note and (precise or finishing_point):
        _as_appointment(draft, snapshot, item, edit, published)
    elif precise:
        window = _explicit_window(item, edit, tz) if edit.startAt else _clock_window(item, edit, tz)
        if window:
            changes.replace(item, window)


def update_participation(item: Item, edit: Edit, snapshot: Snapshot, reference: date | None) -> None:
    if item.kind in ("FLEXIBLE", "PROJECT"):
        tz = zone(snapshot.preferences.timezone)
        if edit.autoPlan is False:
            item.pendingTime = item.pendingTime or PendingTime(
                localDate=None, startMinute=None, endMinute=None, minutes=None, relativeDay=None
            )
        elif (
            edit.autoPlan
            or edit.deadlineAt
            or edit.earliestStartAt
            or edit.executionWindows
            or (edit.startAt and not item.pendingTime)
        ):
            if (
                edit.autoPlan
                and item.pendingTime
                and not (edit.executionWindows or edit.startAt or edit.localDate)
            ):
                activate_pending(
                    item,
                    tz,
                    reference or snapshot.now.astimezone(tz).date(),
                    edit.deadlineAt,
                    edit.earliestStartAt,
                )
            else:
                item.pendingTime = None
