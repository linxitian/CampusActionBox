"""Optional replan advice. The model sees only anonymous workload features."""

from __future__ import annotations

import asyncio
from collections import Counter
from typing import Literal

from pydantic import Field

from ..ai.provider import Provider
from ..ai.shapes import Strict
from ..boundary import Failure
from .problem import Problem

TIMEOUT_SECONDS = 3.5
MAX_UNITS = 16
PROMPT = """请辅助自动重排。输入是匿名的候选工作单元和已扣除保护时段后的分钟数。
用剩余工作量、完整空档的稀缺度、前置依赖、距截止分钟和已有时段，判断哪些单元应优先抢占较早空档，尽量减少重排。
只返回 {"focus":[{"index":1,"weight":8}],"reason":"CAPACITY"}。index 只能用输入中的编号且不重复。
weight 为 0 到 10 整数，5 中性，7 以上偏早安排，时间富余可适当调低。可以省略无需调整的单元。
reason 只能为 DEADLINE、DEPENDENCY、CAPACITY 或 STABILITY。不要生成任何时间、日程或操作。"""

REASONS = {
    "DEADLINE": "截止时间",
    "DEPENDENCY": "前置依赖",
    "CAPACITY": "可用空档与工作量",
    "STABILITY": "保留原计划的需要",
}


class Focus(Strict):
    index: int = Field(ge=1, le=MAX_UNITS)
    weight: int = Field(ge=0, le=10)


class Advice(Strict):
    focus: list[Focus] = Field(max_length=MAX_UNITS)
    reason: Literal["DEADLINE", "DEPENDENCY", "CAPACITY", "STABILITY"]


async def advise(problem: Problem, model: Provider) -> str:
    if not model.enabled():
        return ""
    manual = {item.id for item in problem.s.items if item.prioritySource == "USER"}
    successors = Counter(k for u in problem.units.values() for k in u.before)
    candidates = [
        u
        for u in problem.units.values()
        if u.mutable
        and u.need
        and u.windows
        and u.key[0] not in manual
        and not u.blocked
        and any(problem.days[j].budget for _, _, j in u.windows)
    ]
    if not candidates:
        return ""
    candidates.sort(key=lambda u: (-u.score, u.due or 10**12, u.key[0], u.key[1] or ""))
    units = []
    for index, u in enumerate(candidates[:MAX_UNITS], 1):
        daily = Counter()
        windows = []
        for a, z, j in u.windows:
            daily[j] += z - a
            windows.append(min(z - a, problem.days[j].budget))
        units.append(
            dict(
                index=index,
                need=u.need,
                splittable=u.policy.splittable,
                minimum=u.policy.minMinutes,
                longestGap=max(windows),
                openMinutes=sum(min(n, problem.days[j].budget) for j, n in daily.items()),
                dueIn=u.due - problem.start if u.due else None,
                predecessors=len(u.before),
                successors=successors[u.key],
                priorSessions=len(u.old),
            )
        )
    payload = dict(
        trigger=problem.request.reason,
        units=units,
        budget=sum(d.budget for d in problem.days),
        breakMinutes=problem.gap,
    )
    try:
        async with asyncio.timeout(TIMEOUT_SECONDS):
            answer = await model.ask(Advice, PROMPT, payload)
    except (Failure, TimeoutError, ValueError, OSError):
        return ""
    indexes = {x.index for x in answer.focus}
    if not indexes or len(indexes) != len(answer.focus) or max(indexes) > len(units):
        return ""
    # H = 10 * weight instead of the neutral 50. Its 10% share gives an
    # exact integer delta. Never change the stored priority or constraints.
    for entry in answer.focus:
        unit = candidates[entry.index - 1]
        unit.score += entry.weight - 5
        unit.early = entry.weight >= 7
    return REASONS[answer.reason]
