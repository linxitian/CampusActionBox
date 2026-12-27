"""Combine explicit execution windows with scoped availability and session limits."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from zoneinfo import ZoneInfo

from ..dto import AvailabilityRule, Block, Draft, Interval, Item, Preferences, Snapshot, Step
from ..scheduler.timebox import exact, local, merge, subtract, zone
from .draft_ops import values
from .semantics import preferences, scoped_preferences
from .shapes import Refinement, StepEdit


def merge_intervals(intervals: list[Interval]) -> list[Interval]:
    if len(intervals) <= 1:
        return list(intervals)
    ordered = sorted(intervals, key=lambda w: (w.startAt, w.endAt))
    out: list[Interval] = [ordered[0]]
    for w in ordered[1:]:
        if w.startAt <= out[-1].endAt:
            if w.endAt > out[-1].endAt:
                out[-1] = Interval(startAt=out[-1].startAt, endAt=w.endAt)
        else:
            out.append(w)
    return out


def _day_free_minutes(pref, day) -> list[tuple[int, int]]:
    rules = [r for r in pref.rules if r.localDate == day or r.weekday == day.isoweekday()]
    w_avail = [
        (r.startMinute, r.endMinute) for r in rules if r.localDate is None and r.kind == "AVAILABLE"
    ]
    w_prot = [
        (r.startMinute, r.endMinute) for r in rules if r.localDate is None and r.kind == "PROTECTED"
    ]
    d_avail = [
        (r.startMinute, r.endMinute) for r in rules if r.localDate == day and r.kind == "AVAILABLE"
    ]
    d_prot = [(r.startMinute, r.endMinute) for r in rules if r.localDate == day and r.kind == "PROTECTED"]
    return subtract(merge(subtract(w_avail, w_prot) + d_avail), d_prot)


def _window_slices(w: Interval, pref: Preferences, tz: ZoneInfo) -> list[tuple[date, int, int]]:
    if w.endAt <= w.startAt or (w.endAt - w.startAt) > timedelta(days=1):
        return []
    a = w.startAt.astimezone(tz)
    z = w.endAt.astimezone(tz)
    start_min = a.hour * 60 + a.minute
    end_min = z.hour * 60 + z.minute
    next_midnight = z.date() == a.date() + timedelta(days=1) and end_min == 0
    same_day_end = z.date() == a.date() and end_min >= 1439
    if start_min == 0 and (next_midnight or same_day_end):
        # Date-only full-day constraint still respects user's normal sleep/meal schedule.
        return []
    # "From HH:MM onward" (ends at midnight) unlocks only when HH:MM itself is outside current free time.
    if next_midnight:
        day_free = _day_free_minutes(pref, a.date())
        if any(left <= start_min < right for left, right in day_free):
            return []
    slices: list[tuple[date, int, int]] = []
    if z.date() == a.date():
        slices.append(
            (a.date(), start_min, min(1440, end_min + (1 if z.second > 0 and end_min < 1440 else 0)))
        )
    else:
        if start_min < 1440:
            slices.append((a.date(), start_min, 1440))
        if end_min > 0:
            slices.append((z.date(), 0, min(1440, end_min)))
    return slices


def _extend_day(pref: Preferences, day: date, left: int, right: int) -> bool:
    if left >= right:
        return False
    missing = subtract([(left, right)], _day_free_minutes(pref, day))
    if not missing:
        return False
    existing = [
        (r.startMinute, r.endMinute) for r in pref.rules if r.localDate == day and r.kind == "AVAILABLE"
    ]
    merged_ranges = merge(existing + missing)
    pref.rules = [r for r in pref.rules if not (r.localDate == day and r.kind == "AVAILABLE")] + [
        AvailabilityRule(
            weekday=None,
            localDate=day,
            startMinute=lo,
            endMinute=hi,
            kind="AVAILABLE",
            weight=100,
            reason="本次延长时段",
        )
        for lo, hi in merged_ranges
    ]
    # If a previous temporary single-date PROTECTED rule blocked this explicitly requested slice, trim it.
    next_rules: list[AvailabilityRule] = []
    for r in pref.rules:
        if r.localDate == day and r.kind == "PROTECTED":
            for lo, hi in subtract([(r.startMinute, r.endMinute)], missing):
                next_rules.append(r.model_copy(update={"startMinute": lo, "endMinute": hi}))
        else:
            next_rules.append(r)
    pref.rules = next_rules
    return True


def unlock_explicit_windows(d: Draft, s: Snapshot, windows: list[Interval]) -> None:
    """Honor explicit user-commanded clock ranges that extend beyond default availability or weekly breaks."""
    if not windows:
        return
    tz = zone(s.preferences.timezone)
    pref = (d.temporaryPreferences or s.preferences).model_copy(deep=True)
    changed = False
    for w in windows:
        for day, left, right in _window_slices(w, pref, tz):
            if _extend_day(pref, day, left, right):
                changed = True
    if changed:
        d.temporaryPreferences = pref if pref != s.preferences else None


def _sync_temp_available_to_windows(
    d: Draft, s: Snapshot, added_rules: list[AvailabilityRule], edited_window_ids: set[str]
) -> None:
    """When temporary single-date AVAILABLE rules are added, expand matching item windows on that date."""
    dated = [r for r in added_rules if r.localDate is not None and r.kind == "AVAILABLE"]
    if not dated:
        return
    tz = zone(s.preferences.timezone)
    for item in values(d, "ITEM"):
        if (
            item.kind not in ("FLEXIBLE", "PROJECT")
            or not item.executionWindows
            or item.id in edited_window_ids
        ):
            continue
        extra: list[Interval] = []
        item_days = {
            d0
            for w in item.executionWindows
            for d0 in (
                w.startAt.astimezone(tz).date(),
                (w.endAt - timedelta(seconds=1)).astimezone(tz).date(),
            )
        }
        for r in dated:
            if r.localDate in item_days:
                extra.append(
                    Interval(
                        startAt=exact(local(r.localDate, r.startMinute, tz), tz),
                        endAt=exact(
                            local(
                                r.localDate + timedelta(days=1) if r.endMinute == 1440 else r.localDate,
                                0 if r.endMinute == 1440 else r.endMinute,
                                tz,
                            ),
                            tz,
                        ),
                    )
                )
        if extra:
            item.executionWindows = merge_intervals(list(item.executionWindows) + extra)


def _preview_blocks(previous: Draft, s: Snapshot) -> list[Block]:
    current = {b.id: b for b in s.blocks if b.status in ("ACTIVE", "BLOCKED") and b.endAt > s.now}
    if previous.plan:
        for o in previous.plan.operations:
            if o.op == "CREATE_BLOCK":
                current[o.block.id] = o.block
            elif o.op == "REMOVE_BLOCK":
                current.pop(o.blockId, None)
            elif o.blockId in current:
                current[o.blockId] = current[o.blockId].model_copy(
                    update={"startAt": o.startAt, "endAt": o.endAt}
                )
    return list(current.values())


def _can_extend(
    blocks: list[Block],
    ranges: list[tuple[date, int, int]],
    tz: ZoneInfo,
    merge_sessions: bool,
    has_unplanned: bool,
) -> bool:
    if merge_sessions and has_unplanned:
        return True
    days = set()
    for block in blocks:
        end = block.endAt.astimezone(tz)
        minute = end.hour * 60 + end.minute
        if any(day == end.date() and start <= minute < stop for day, start, stop in ranges):
            return True
        day = block.startAt.astimezone(tz).date()
        if merge_sessions and day in days:
            return True
        days.add(day)
    return False


def _extend_session_caps(
    d: Draft,
    s: Snapshot,
    previous: Draft,
    added_rules: list[AvailabilityRule],
    instruction: str,
    explicit_max: set[tuple[str, str | None]],
) -> None:
    """When the user asks to extend continuously or merge segments, relax maxMinutes on matching units."""
    want_merge = bool(re.search(r"合并|连成|连在一起|不分段|不要分段", instruction))
    want_extend = want_merge or bool(re.search(r"延长|顺延|接续|接着", instruction))
    if not want_extend:
        return
    tz = zone(s.preferences.timezone)
    pref = d.temporaryPreferences or s.preferences
    daily_cap = min(1440, pref.maxDailyTaskMinutes)
    unlocked_ranges = [
        (r.localDate, r.startMinute, r.endMinute)
        for r in added_rules
        if r.localDate is not None and r.kind == "AVAILABLE"
    ]
    if not want_merge and not unlocked_ranges:
        return
    blocks = _preview_blocks(previous, s)
    unscheduled_keys = (
        {(u.itemId, u.stepId) for u in previous.plan.unscheduled} if previous.plan else set()
    )
    by_unit: dict[tuple[str, str | None], list[Block]] = {}
    for b in blocks:
        by_unit.setdefault((b.itemId, b.stepId), []).append(b)
    for item in values(d, "ITEM"):
        if item.kind not in ("FLEXIBLE", "PROJECT"):
            continue
        parts = [x for x in values(d, "STEP") if x.itemId == item.id and x.status != "CANCELLED"]
        targets: list[tuple[str | None, Item | Step]] = (
            [(x.id, x) for x in parts if x.status in ("PENDING", "IN_PROGRESS")]
            if parts
            else [(None, item)]
        )
        for step_id, obj in targets:
            key = (item.id, step_id)
            if key in explicit_max:
                continue
            need = obj.remainingMinutes if obj.remainingMinutes is not None else obj.estimatedMinutes or 0
            if need <= obj.sessionPolicy.maxMinutes or need > daily_cap:
                continue
            if _can_extend(
                by_unit.get(key, []), unlocked_ranges, tz, want_merge, key in unscheduled_keys
            ):
                obj.sessionPolicy.maxMinutes = need


@dataclass
class WindowChanges:
    """Track explicit windows and session limits until all item and step edits are known."""

    unlocked: list[Interval] = field(default_factory=list)
    edited: set[str] = field(default_factory=set)
    explicit_max: set[tuple[str, str | None]] = field(default_factory=set)

    def replace(self, item: Item, window: Interval) -> None:
        item.executionWindows = [window]
        self.unlocked.append(window)
        self.edited.add(item.id)

    def record_step(self, draft: Draft, parent: Item, edit: StepEdit) -> None:
        parts = [step for step in values(draft, "STEP") if step.itemId == parent.id]
        if edit.maxSession is not None and edit.step and edit.step <= len(parts):
            self.explicit_max.add((parent.id, parts[edit.step - 1].id))
        if not edit.executionWindows:
            return
        windows = merge_intervals(edit.executionWindows)
        self.unlocked.extend(windows)
        if parent.executionWindows:
            parent.executionWindows = merge_intervals(parent.executionWindows + windows)
            self.edited.add(parent.id)
        for part in parts:
            if part.executionWindows:
                part.executionWindows = merge_intervals(part.executionWindows)

    def apply(
        self,
        draft: Draft,
        snapshot: Snapshot,
        previous: Draft,
        instruction: str,
        added: list[AvailabilityRule],
    ) -> None:
        unlock_explicit_windows(draft, snapshot, self.unlocked)
        _sync_temp_available_to_windows(draft, snapshot, added, self.edited)
        before = (previous.temporaryPreferences or snapshot.preferences).rules
        after = (draft.temporaryPreferences or snapshot.preferences).rules
        new_rules = [rule for rule in after if rule not in before]
        _extend_session_caps(draft, snapshot, previous, new_rules, instruction, self.explicit_max)


def temporary_rules(d: Draft, s: Snapshot, patch: Refinement, instruction: str) -> list[AvailabilityRule]:
    added_temp_rules: list[AvailabilityRule] = []
    if patch.temporary:
        previous_preferences = d.temporaryPreferences or s.preferences
        scoped = scoped_preferences(
            patch.temporary, instruction, s.now.astimezone(zone(s.preferences.timezone)).date()
        )
        proposed, messages = preferences(previous_preferences, scoped)
        # Models sometimes include an empty optional patch with unrelated field edits.
        if proposed != previous_preferences:
            added_temp_rules = [r for r in proposed.rules if r not in previous_preferences.rules]
            d.temporaryPreferences = proposed if proposed != s.preferences else None
        d.ambiguities.extend(m for m in messages if m.blocking or not patch.edits)
    return added_temp_rules
