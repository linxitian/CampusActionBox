from __future__ import annotations

import calendar
import re
import unicodedata
from datetime import date, datetime, timedelta
from uuid import uuid4

from rapidfuzz.fuzz import ratio

from .shapes import Finding, Part, PreferencePatch
from ..dto import (
    Ambiguity,
    Preferences,
    SessionPolicy,
    AvailabilityRule,
    Step,
    Dependency,
    Item,
    Snapshot,
)
from ..scheduler.timebox import check, zone
from ..scheduler.ordering import estimate, topology


def uid() -> str:
    return str(uuid4())


def issue(
    target: str | None, field: str, message: str, blocking=True, value: str | None = None
) -> Ambiguity:
    a = Ambiguity(targetId=target, field=field, message=message, blocking=blocking)
    if value:
        a.proposedValue = value
    return a


def normalized(text: str) -> str:
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", text).casefold())


def duration(part: Part | Finding) -> int | None:
    if part.minutes:
        return part.minutes
    if part.estimate:
        v = part.estimate
        return estimate(v.o, v.m, v.p)[0]
    return None


def session(p: Preferences, split: bool | None, max_length: int | None = None) -> SessionPolicy:
    cap = max_length or p.maxSessionMinutes or max(120, p.preferredSessionMinutes)
    return SessionPolicy(
        splittable=split if split is not None else p.defaultSplittable is not False,
        minMinutes=min(p.minSessionMinutes, cap),
        preferredMinutes=min(p.preferredSessionMinutes, cap),
        maxMinutes=cap,
    )


def breakdown(item: Item, parts: list[Part], prefs: Preferences) -> tuple[list[Step], list[Dependency]]:
    result = []
    links = []
    for part in parts:
        minutes = duration(part)
        check(part.title.strip() and minutes, "任务步骤缺少名称或预计用时。")
        result.append(
            Step(
                id=uid(),
                itemId=item.id,
                title=part.title.strip(),
                description=part.description,
                estimatedMinutes=minutes,
                remainingMinutes=minutes,
                status="PENDING",
                deadlineAt=part.deadlineAt,
                earliestStartAt=part.earliestStartAt,
                executionWindows=part.executionWindows,
                sessionPolicy=session(prefs, part.splittable, item.sessionPolicy.maxMinutes),
                revision=1,
            )
        )
    for j, part in enumerate(parts):
        for index in part.after:
            check(1 <= index <= len(result), "步骤依赖指向不存在的序号。")
            links.append(Dependency(predecessorId=result[index - 1].id, successorId=result[j].id))
    topology((s.id for s in result), ((e.predecessorId, e.successorId) for e in links))
    return result, links


def allocate(steps: list[Step], minutes: int):
    active = [s for s in steps if s.status not in ("CANCELLED", "COMPLETED")]
    used = [max(0, s.estimatedMinutes - s.remainingMinutes) for s in active]
    target = minutes - sum(used)
    check(active and target >= len(active), "目标时长不足以保留已有进度和未完成步骤。")
    original = sum(max(1, x.remainingMinutes) for x in active)
    left = target
    for j, s in enumerate(active):
        size = max(1, round(target * max(1, s.remainingMinutes) / original))
        s.remainingMinutes = left if j == len(active) - 1 else min(size, left - len(active) + j + 1)
        s.estimatedMinutes = used[j] + s.remainingMinutes
        left -= s.remainingMinutes


def scoped_preferences(patch: PreferencePatch, instruction: str, local_day: date) -> PreferencePatch:
    """A single explicit relative day must never become a repeating rule."""
    if not patch.rules or re.search(
        r"每|周|星期|礼拜|一直|长期|从(?:今|明|后)天开始|以后|起都|平时|工作日|连续|未来|接下来|从.+起",
        instruction,
    ):
        return patch
    if not re.search(r"今天|今日|今晚|明天|明晚|明早|明日|后天", instruction):
        return patch
    target = relative_day(instruction, local_day)
    if target is None:
        return patch
    normalized = patch.model_copy(deep=True)
    for rule in normalized.rules:
        second_half = (
            rule.start == 0
            and any(
                r.end == 1440 and r.start > 0 and r.kind == rule.kind and r.operation == rule.operation
                for r in normalized.rules
            )
            and (
                rule.localDate == target + timedelta(days=1)
                or (target.isoweekday() % 7 + 1) in rule.days
                or bool(re.search("跨|午夜|次日|凌晨", instruction))
            )
        )
        rule.localDate = target + timedelta(days=int(second_half))
        rule.days = []
    return normalized


def preference_answer(current: Preferences, proposed: Preferences, patch: PreferencePatch) -> str:
    if proposed == current:
        return patch.reply or "当前作息已符合这次要求。"

    def clock(minute: int) -> str:
        return f"{minute // 60:02}:{minute % 60:02}"

    def label(rule: AvailabilityRule) -> str:
        day = (
            f"仅 {rule.localDate}"
            if rule.localDate
            else "每周" + "一二三四五六日"[(rule.weekday or 1) - 1]
        )
        kind = {"AVAILABLE": "可安排", "PROTECTED": "留空", "PREFERRED": "优先安排"}[rule.kind]
        return f"{day} {clock(rule.startMinute)}–{clock(rule.endMinute)} {kind}"

    def key(r: AvailabilityRule):
        return r.localDate, r.weekday, r.kind, r.startMinute, r.endMinute, r.weight

    old = {key(r) for r in current.rules}
    new = {key(r) for r in proposed.rules}
    changes = [label(r) for r in proposed.rules if key(r) not in old]
    changes += ["取消" + label(r) for r in current.rules if key(r) not in new]
    for field, title in (
        ("maxDailyTaskMinutes", "每天最多"),
        ("breakMinutes", "任务间休息"),
        ("bufferMinutes", "预留缓冲"),
        ("minSessionMinutes", "每次至少"),
        ("preferredSessionMinutes", "理想时长"),
        ("maxSessionMinutes", "每次最多"),
    ):
        if getattr(current, field) != getattr(proposed, field):
            changes.append(f"{title} {getattr(proposed, field)} 分钟")
    for field, title in (
        ("preserveExistingPlans", "尽量保留已有安排"),
        ("defaultSplittable", "默认允许拆分"),
    ):
        if getattr(current, field) != getattr(proposed, field):
            changes.append(("开启" if getattr(proposed, field) else "关闭") + title)
    if not changes:
        return patch.reply or "已更新规则说明，请核对后采用。"
    more = f"等 {len(changes)} 项调整" if len(changes) > 4 else ""
    return "建议" + "，".join(changes[:4]) + more + "。"


def preferences(current: Preferences, patch: PreferencePatch) -> tuple[Preferences, list[Ambiguity]]:
    proposed = current.model_copy(deep=True)
    questions = [issue(None, "preferences", q) for q in patch.questions]
    for name in [
        "breakMinutes",
        "bufferMinutes",
        "maxDailyTaskMinutes",
        "minSessionMinutes",
        "preferredSessionMinutes",
        "maxSessionMinutes",
        "preserveExistingPlans",
        "defaultSplittable",
    ]:
        if (v := getattr(patch, name)) is not None:
            setattr(proposed, name, v)
    expanded = []
    for part in patch.rules:
        check(
            part.start != part.end and bool(part.days) != bool(part.localDate),
            "请提供明确的偏好日期和时段。",
        )
        for d in dict.fromkeys(part.days or [None]):
            intervals = [(d, part.localDate, part.start, part.end if part.end > part.start else 1440)]
            if 0 < part.end < part.start:
                intervals.append(
                    (
                        d % 7 + 1 if d else None,
                        part.localDate + timedelta(days=1) if part.localDate else None,
                        0,
                        part.end,
                    )
                )
            for day, local_date, start, end in intervals:
                new = AvailabilityRule(
                    weekday=day,
                    localDate=local_date,
                    startMinute=start,
                    endMinute=end,
                    kind=part.kind,
                    weight=80 if part.kind == "PREFERRED" else 100,
                    reason=part.reason[:120],
                )
                expanded.append((part.operation, new))

    def scope(r):
        return r.weekday, r.localDate, r.kind

    # Clear previous rules only once, before adding any piece of this turn.
    replaced = {scope(r) for op, r in expanded if op == "REPLACE"}
    proposed.rules = [r for r in proposed.rules if scope(r) not in replaced]
    for op, new in expanded:
        proposed.rules = [
            r
            for r in proposed.rules
            if scope(r) != scope(new) or (r.startMinute, r.endMinute) != (new.startMinute, new.endMinute)
        ]
        if op != "REMOVE":
            proposed.rules.append(new)
    if (
        not proposed.minSessionMinutes
        <= proposed.preferredSessionMinutes
        <= (proposed.maxSessionMinutes or 1440)
    ):
        questions.append(issue(None, "sessionPolicy", "请核对单次时长的最小值、理想值和上限。"))
    if not patch.rules and not questions and proposed == current:
        questions.append(
            issue(None, "preferences", "没有可执行的偏好变化，请说明具体日期和时段。", False)
        )
    return proposed, questions


EXPLICIT_DATE = re.compile(
    r"(?:\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}"
    r"|\d{1,2}\s*月\s*\d{1,2}\s*[日号]"
    r"|(?<![\d/.-])\d{1,2}/\d{1,2}(?![\d/.-]))"
)
BARE_DAY = re.compile(
    r"(?<![\d月./年\-第栋座])(\d{1,2})\s*[日号](?![楼室门厅线桌位座排组班批号])"
)
TEACHING_WEEK = re.compile(r"第\s*(?:\d{1,2}|[一二三四五六七八九十两]+)\s*(?:教学)?周")


def _explicit_dates(text: str, anchor: date | int) -> set[date]:
    """Never interpret a full date a second time using the current year."""
    found: set[date] = set()
    spans: list[tuple[int, int]] = []
    year = anchor if isinstance(anchor, int) else anchor.year
    for m in EXPLICIT_DATE.finditer(text):
        spans.append(m.span())
        fields = [int(x) for x in re.findall(r"\d+", m[0])]
        if len(fields) == 3:
            y, month, day = fields
        else:
            month, day = fields
            y = year
            before = text[max(0, m.start() - 4) : m.start()]
            if "去年" in before:
                y -= 1
            elif "明年" in before or (
                "今年" not in before and isinstance(anchor, date) and anchor.month >= 10 and month <= 3
            ):
                y += 1
        try:
            found.add(date(y, month, day))
        except ValueError:
            pass
    if isinstance(anchor, date):
        for m in BARE_DAY.finditer(text):
            if any(a <= m.start() < b for a, b in spans):
                continue
            day = int(m[1])
            if not 1 <= day <= 31:
                continue
            before = text[max(0, m.start() - 4) : m.start()]
            y, month = anchor.year, anchor.month
            if re.search(r"下个?月", before):
                y, month = (y + 1, 1) if month == 12 else (y, month + 1)
            elif re.search(r"上个?月", before):
                y, month = (y - 1, 12) if month == 1 else (y, month - 1)
            elif not re.search(r"本|这个?月", before) and day < anchor.day:
                y, month = (y + 1, 1) if month == 12 else (y, month + 1)
            try:
                found.add(date(y, month, day))
            except ValueError:
                pass
    return found


_DAY_TOKEN = re.compile(
    r"大后天|后天|今天|今晚|今日|明天|明晚|明早|明日|月底|月末|本月结束|"
    r"(?:\d{1,3}|[一二两三四五六七八九十])天后|(?:本|这|下下?)?(?:周|星期)[一二三四五六日天]"
)


def date_clause(text: str, title: str, kind: str) -> str:
    """Choose the clause for this action when the provider quotes the entire notice."""
    if len(_DAY_TOKEN.findall(text)) + len(EXPLICIT_DATE.findall(text)) + len(BARE_DAY.findall(text)) < 2:
        return text
    clauses = [
        c
        for c in re.split(r"[，,。！？；;\n]", text)
        if _DAY_TOKEN.search(c) or EXPLICIT_DATE.search(c) or BARE_DAY.search(c)
    ]
    name = normalized(title)
    matching = [c for c in clauses if name and name in normalized(c)]
    if len(matching) == 1:
        return matching[0]
    if kind in ("FLEXIBLE", "PROJECT"):
        due = [c for c in clauses if re.search(r"截止|提交|交报告|交作业|完成", c)]
        if len(due) == 1:
            return due[0]
    return text


def relative_day(text: str, ref: date) -> date | None:
    if EXPLICIT_DATE.search(text) or TEACHING_WEEK.search(text):
        return None
    tokens = _DAY_TOKEN.findall(text)
    if len(set(tokens)) > 1:
        return None
    if "大后天" in text:
        return ref + timedelta(days=3)
    if re.search(r"明天|明晚|明早|明日", text):
        return ref + timedelta(days=1)
    if re.search(r"今天|今晚|今日", text):
        return ref
    if "后天" in text:
        return ref + timedelta(days=2)
    if re.search(r"月底|月末|本月结束", text):
        return ref.replace(day=calendar.monthrange(ref.year, ref.month)[1])
    if match := re.search(r"(\d{1,3}|[一二两三四五六七八九十])天后", text):
        n = match[1]
        number = int(n) if n.isdecimal() else 2 if n == "两" else "零一二三四五六七八九十".index(n)
        return ref + timedelta(days=number)
    if match := re.search(r"(本|这|下|下下)?(?:周|星期)([一二三四五六日天])", text):
        target = "一二三四五六日".find(match[2].replace("天", "日"))
        offset = target - ref.weekday()
        if match[1] in ("下", "下下"):
            offset += 7 * len(match[1])
        elif not match[1] and offset < 0:
            offset += 7
        return ref + timedelta(days=offset)
    return None


_DURATION = (
    r"(?:\d+(?:\.\d+)?|[一二三四五六七八九十两半]+)\s*(?:个半|个)?"
    r"(?:小时|分钟|刻钟|分(?!之)|mins?\b|h(?:ours?)?\b)"
)


def fixed_time_evidence(text: str) -> tuple[bool, bool]:
    """A reminder offset cannot give an activity an end time."""
    raw = re.sub(
        rf"(?:提前|开始前|会前|课前)\s*{_DURATION}|{_DURATION}\s*(?:前|后)?(?:提醒|通知)",
        "",
        text,
        flags=re.IGNORECASE,
    )
    clocks = re.findall(
        r"(?:[0-2]?\d|[一二三四五六七八九十两]+)\s*(?:[:：]\d{1,2}|点|时(?!间)|[ap]m\b)",
        raw,
        re.IGNORECASE,
    )
    compact_range = re.search(
        r"(?<![\d-])[一二三四五六七八九十两\d]{1,3}\s*(?:点|时|[:：]\d\d)?\s*"
        r"[-~—–～至到]\s*(?:上午|中午|下午|晚上)?\s*[一二三四五六七八九十两\d]{1,3}"
        r"(?:点|时|[:：]\d\d)",
        raw,
    )
    return len(clocks) >= 2 or bool(compact_range), bool(re.search(_DURATION, raw, re.IGNORECASE))


def normalize_time(f: Finding, s: Snapshot, ref: datetime | None, has_images: bool) -> list[str]:
    if f.kind == "COURSE":
        if f.intent == "MOVE_CLASS" and re.search(
            r"结束时间(?:另行|另|待|未)|结束(?:另行|待定|未知)|时长待定", f.evidence
        ):
            f.endAt = None
        explicit_course = _explicit_dates(f.evidence, (f.originalLocalDate or s.now.date()).year)
        if (
            f.intent in ("MOVE_CLASS", "CANCEL_CLASS")
            and has_images
            and not (ref or f.publishedAt)
            and relative_day(f.evidence, s.now.date())
            and (not f.originalLocalDate or f.originalLocalDate not in explicit_course)
        ):
            f.originalLocalDate = None
            f.startAt = f.endAt = None
        return []
    tz = zone(s.preferences.timezone)
    anchor = ref or f.publishedAt or (None if has_images else s.now)
    evidence = date_clause(f.evidence, f.originalTitle or f.title, f.kind)
    base = f.startAt if f.kind == "FIXED" else f.deadlineAt
    today = (anchor or s.now).astimezone(tz).date()
    explicit = _explicit_dates(evidence, today)
    relative = relative_day(evidence, today)
    target = next(iter(explicit)) if len(explicit) == 1 else relative
    notices = []
    if f.kind == "FIXED":
        clock_range, length = fixed_time_evidence(evidence)
        if not length:
            f.minutes = None
        if not length and not clock_range and (f.startAt or f.startClock):
            f.endAt = f.endClock = None
    if relative and not anchor:
        # Keep only supported clocks until the screenshot's publication date is known.
        if f.kind == "FIXED":
            if f.startAt:
                f.startClock = f.startAt.astimezone(tz).strftime("%H:%M")
            if f.endAt:
                f.endClock = f.endAt.astimezone(tz).strftime("%H:%M")
        f.startAt = f.endAt = f.deadlineAt = None
        return ["截图中的相对日期缺少通知发布时间，请核对具体日期。"]
    if target and f.localDate:
        f.localDate = target
    if base and target:
        actual = base.astimezone(tz).date()
        if actual != target:
            shift = target - actual
            if f.kind == "FIXED":
                f.startAt = f.startAt.astimezone(tz) + shift
                if f.endAt:
                    f.endAt = f.endAt.astimezone(tz) + shift
            else:
                f.deadlineAt = f.deadlineAt.astimezone(tz) + shift
            notices.append("已按原文核对日期。" if explicit else "已按通知发布时间核对相对日期。")
    return notices


def same_kind(a: str, b: str) -> bool:
    return a == b or {a, b} == {"FLEXIBLE", "PROJECT"}


def closest(f: Finding, s: Snapshot) -> tuple[Item | None, float]:
    title = normalized(f.originalTitle or f.title)
    by_id = {i.id: i for i in s.items}
    best = None
    best_score = 0.0
    for other in s.items:
        if other.status not in ("PENDING", "IN_PROGRESS") or not same_kind(other.kind, f.kind):
            continue
        name = ratio(title, normalized(other.title)) / 100
        if name < 0.60:
            continue
        course = by_id.get(other.relatedCourseId)
        if course and f.relatedCourse and normalized(course.title) != normalized(f.relatedCourse):
            continue
        block = next((b for b in s.blocks if b.itemId == other.id and b.status == "ACTIVE"), None)
        left = f.startAt if other.kind == "FIXED" else f.deadlineAt
        right = block.startAt if other.kind == "FIXED" and block else other.deadlineAt
        if left and right and left != right:
            continue
        time = 1 if left and left == right else 0
        if f.kind == "COURSE":
            if not any(
                r.itemId == other.id
                and r.weekday == f.weekday
                and r.startPeriod == f.startPeriod
                and r.endPeriod == f.endPeriod
                and set(r.weeks) == set(f.weeks or [])
                for r in s.courseRules
            ):
                continue
            time = 1
        linked = 1 if course and f.relatedCourse else 0
        content = (
            ratio(normalized(f.description), normalized(other.description)) / 100
            if f.description and other.description
            else 0
        )
        score = 0.45 * name + 0.30 * time + 0.15 * linked + 0.10 * content
        if score > best_score:
            best, best_score = other, score
    return best, best_score


def unique_target(f: Finding, s: Snapshot) -> Item | None:
    name = normalized(f.originalTitle or f.title)
    if f.intent in ("MOVE_CLASS", "CANCEL_CLASS"):
        # Strip an action suffix only with a corresponding, verbatim course in the notice.
        # Do not use a fuzzy title match to select an existing record for modification.
        trimmed = re.sub(r"^(?:调课|停课)(?:通知)?|(?:调课|停课|课程调整)(?:通知)?$", "", name)
        if trimmed and trimmed in normalized(f.evidence):
            name = trimmed
    possible = [
        i
        for i in s.items
        if normalized(i.title) == name
        and same_kind(i.kind, f.kind)
        and i.status in ("PENDING", "IN_PROGRESS")
    ]
    if f.relatedCourse and f.kind != "COURSE":
        linked = {
            i.id
            for i in s.items
            if i.kind == "COURSE" and normalized(i.title) == normalized(f.relatedCourse)
        }
        possible = [i for i in possible if i.relatedCourseId in linked]
    if f.intent == "CANCEL":
        if f.startAt:
            same_time = {
                b.itemId
                for b in s.blocks
                if b.status == "ACTIVE" and b.startAt == f.startAt and (not f.endAt or f.endAt == b.endAt)
            }
            possible = [i for i in possible if i.id in same_time]
        if f.deadlineAt:
            possible = [i for i in possible if i.deadlineAt == f.deadlineAt]
    if f.intent in ("MOVE_CLASS", "CANCEL_CLASS") and f.originalLocalDate and len(possible) > 1:
        day = f.originalLocalDate
        terms = {t.id: t for t in s.semesters}
        matching = {
            r.itemId
            for r in s.courseRules
            if r.weekday == day.isoweekday()
            and r.semesterId in terms
            and ((day - terms[r.semesterId].week1Monday).days // 7 + 1) in r.weeks
        }
        possible = [i for i in possible if i.id in matching]
    if len(possible) == 1:
        return possible[0]
    return None
