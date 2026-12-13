from collections import deque
from math import ceil, floor
from typing import Iterable
from .timebox import check


def topology(nodes: Iterable[str], pairs: Iterable[tuple[str, str]]) -> list[str]:
    incoming = {n: 0 for n in nodes}
    outgoing = {n: [] for n in incoming}
    seen = set()
    for a, b in pairs:
        check(
            a != b and a in incoming and b in incoming and (a, b) not in seen,
            "前置步骤缺失、自引用或重复。",
        )
        incoming[b] += 1
        outgoing[a].append(b)
        seen.add((a, b))
    ready = deque(k for k, n in incoming.items() if not n)
    result = []
    while ready:
        a = ready.popleft()
        result.append(a)
        for b in outgoing[a]:
            incoming[b] -= 1
            if not incoming[b]:
                ready.append(b)
    check(len(result) == len(incoming), "步骤包含循环依赖。")
    return result


def estimate(
    o: int, m: int, p: int, user: int | None = None, ratios: Iterable[float] = ()
) -> tuple[int, str]:
    check(0 < o <= m <= p <= 525600, "三点估时应从小到大排列。")
    if user is not None:
        check(user > 0, "手动用时必须为正。")
        return user, "USER"
    values = list(ratios)
    baseline = ceil((o + 4 * m + p) / 6)
    if len(values) < 5:
        return baseline, "PERT"
    gain = 1.0
    for value in values:
        check(value > 0, "历史耗时比值无效。")
        gain = 0.8 * gain + 0.2 * value
    return max(1, ceil(baseline * min(2, max(0.5, gain)))), "PERT_CALIBRATED"


def priority(
    hours: float | None,
    importance: int,
    remaining: int,
    free: int,
    successors: int,
    habit: int = 50,
    user: int | None = None,
) -> int:
    if user is not None:
        return user
    urgency = 20 if hours is None else 100 * min(1, max(0, 1 - hours / 168))
    risk = 100 * min(1, remaining / max(1, free))
    blocked = 100 * min(1, successors / 5)
    return floor(0.35 * urgency + 0.25 * importance + 0.20 * risk + 0.10 * blocked + 0.10 * habit + 0.5)
