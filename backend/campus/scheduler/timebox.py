"""All intervals use half-open UTC minutes. Calendar rules remain local, never a fixed UTC offset."""

from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, date, datetime, time, timedelta
from math import ceil, floor
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..boundary import invalid
from ..dto import Block, Snapshot

Span = tuple[int, int]
LIVE = {"IN_PROGRESS", "PENDING"}


def check(condition, message: str):
    if not condition:
        raise invalid(message)


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise invalid("未知时区，请检查地区设置。") from exc


def lower(dt: datetime) -> int:
    return floor(dt.timestamp() / 60)


def upper(dt: datetime) -> int:
    return ceil(dt.timestamp() / 60)


def exact(minute: int, tz: ZoneInfo) -> datetime:
    return datetime.fromtimestamp(minute * 60, tz)


def local(day: date, minute: int, tz: ZoneInfo) -> int:
    check(0 <= minute <= 1440, "分钟超出日期范围。")
    t = datetime.combine(day, time()) + timedelta(minutes=minute)
    found = set()
    for fold in (0, 1):
        candidate = t.replace(tzinfo=tz, fold=fold).astimezone(UTC)
        if candidate.astimezone(tz).replace(tzinfo=None) == t:
            found.add(lower(candidate))
    check(len(found) == 1, "作息时间处于夏令时跳变区间，请指定明确时间。")
    return found.pop()


def merge(spans: Iterable[Span]) -> list[Span]:
    result: list[Span] = []
    for a, b in sorted(spans):
        check(a < b, "时间区间必须为正。")
        if result and a <= result[-1][1]:
            result[-1] = (result[-1][0], max(result[-1][1], b))
        else:
            result.append((a, b))
    return result


def subtract(available: Iterable[Span], occupied: Iterable[Span]) -> list[Span]:
    busy = merge(occupied)
    result = []
    j = 0
    for left, right in merge(available):
        while j < len(busy) and busy[j][1] <= left:
            j += 1
        while j < len(busy) and busy[j][0] < right:
            a, b = busy[j]
            if a > left:
                result.append((left, a))
            left = max(left, b)
            if left >= right:
                break
            j += 1
        if left < right:
            result.append((left, right))
    return result


def intersect(first: Iterable[Span], second: Iterable[Span]) -> list[Span]:
    left = merge(first)
    right = merge(second)
    i = j = 0
    result = []
    while i < len(left) and j < len(right):
        a, b = left[i]
        c, d = right[j]
        if max(a, c) < min(b, d):
            result.append((max(a, c), min(b, d)))
        if b <= d:
            i += 1
        else:
            j += 1
    return result


def course_blocks(s: Snapshot, start: int, end: int) -> list[Block]:
    semesters = {x.id: x for x in s.semesters}
    periods = {}
    for t in s.semesters:
        check(t.week1Monday.isoweekday() == 1, "第一教学周应从周一开始。")
        tz = zone(t.timezone)
        last = 0
        for p in sorted(t.periods, key=lambda p: p.periodNo):
            key = t.id, p.periodNo
            check(key not in periods and last <= p.startMinute < p.endMinute, "上课节次重复或时间交叉。")
            last = p.endMinute
            periods[key] = p
    exceptions = {(e.ruleId, e.originalLocalDate): e for e in s.courseExceptions}
    check(len(exceptions) == len(s.courseExceptions), "同一课次有重复调课记录。")
    course_items = {i.id: i for i in s.items if i.kind == "COURSE"}
    result = []
    for rule in s.courseRules:
        term = semesters.get(rule.semesterId)
        first = periods.get((rule.semesterId, rule.startPeriod))
        last = periods.get((rule.semesterId, rule.endPeriod))
        check(
            term
            and first
            and last
            and rule.startPeriod <= rule.endPeriod
            and rule.itemId in course_items,
            "课程关联的学期、节次或对象不存在。",
        )
        tz = zone(term.timezone)
        for w in rule.weeks:
            check(1 <= w <= term.weekCount, "教学周超出学期。")
            day = term.week1Monday + timedelta(days=7 * (w - 1) + rule.weekday - 1)
            exception = exceptions.pop((rule.id, day), None)
            if exception:
                if exception.action == "CANCEL":
                    check(
                        exception.startAt is None and exception.endAt is None,
                        "停课记录不应包含调课时间。",
                    )
                    continue
                check(
                    exception.startAt and exception.endAt and exception.startAt < exception.endAt,
                    "调课时间不正确。",
                )
                left, right = exception.startAt, exception.endAt
            else:
                left = exact(local(day, first.startMinute, tz), tz)
                right = exact(local(day, last.endMinute, tz), tz)
            if (
                course_items[rule.itemId].status not in LIVE
                or lower(left) >= end
                or upper(right) <= start
            ):
                continue
            result.append(
                Block(
                    id=f"{rule.id}:{day}",
                    itemId=rule.itemId,
                    stepId=None,
                    startAt=left,
                    endAt=right,
                    mobility="IMMUTABLE",
                    source="COURSE",
                    status="ACTIVE",
                    revision=exception.revision if exception else rule.revision,
                )
            )
    check(not exceptions, "调课未关联到真实课次。")
    return result
