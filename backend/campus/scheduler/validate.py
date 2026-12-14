"""Treat every proposed diff, including the local solver's output, as untrusted."""

from __future__ import annotations

from uuid import NAMESPACE_URL, uuid5

from ..boundary import stale
from ..dto import Block, CreateBlock, MoveBlock, RemoveBlock, PlanResult, SessionPolicy, Unscheduled
from .problem import Problem, Key, Unit
from .timebox import Span, check, exact, lower, upper

Placement = dict[Key, list[Span]]


def effective_max(policy: SessionPolicy, gap: int) -> int:
    """When breakMinutes == 0 on a splittable unit, zero-gap splits create no rest break."""
    return 1440 if policy.splittable and gap == 0 else policy.maxMinutes


def coalesce_spans(u: Unit, spans: list[Span], gap: int) -> list[Span]:
    """Merge touching same-window spans of the same mutable splittable unit when gap == 0."""
    if not spans or gap != 0 or not u.policy.splittable:
        return sorted(spans)
    cap = effective_max(u.policy, gap)
    ordered = sorted(spans)
    merged: list[Span] = []
    for a, b in ordered:
        if merged and merged[-1][1] == a:
            pa, _ = merged[-1]
            if b - pa <= cap and any(left <= pa and b <= right for left, right, _ in u.windows):
                merged[-1] = (pa, b)
                continue
        merged.append((a, b))
    return merged


def total(spans: list[Span]) -> int:
    return sum(b - a for a, b in spans)


def full(u: Unit, placed: Placement) -> bool:
    return total(placed.get(u.key, [])) >= u.need and u.remaining > 0


def reason(p: Problem, u: Unit, slots: Placement, limited: bool = False) -> str:
    if u.blocked:
        return "LOCK_CONFLICT"
    if u.due is not None and u.due <= p.start:
        return "DEADLINE_PASSED"
    if not u.remaining:
        return "MISSING_DATA"
    if any(pred not in p.units or not full(p.units[pred], slots) for pred in u.before):
        return "DEPENDENCY"
    if u.windows and sum(p.days[j].budget for j in {j for a, b, j in u.windows}) < u.need:
        return "DAILY_LIMIT"
    if limited:
        return "SOLVER_LIMIT"
    if u.due and u.due > p.end:
        return "OUTSIDE_HORIZON"
    return "NO_WINDOW"


def validate_slots(p: Problem, slots: Placement):
    budgets = [d.budget for d in p.days]
    busy = []
    for key, spans in slots.items():
        u = p.units.get(key)
        check(u and u.mutable, "计划修改了范围外的任务。")
        check(not spans or u.remaining > 0, "未估时的任务不能分配时段。")
        work = total(spans)
        check(work <= u.need, "计划超过剩余工作量。")
        if not u.policy.splittable:
            check(
                not spans or len(spans) == 1 and work == u.need and not u.kept,
                "不可拆分任务必须一次完整安排。",
            )
        ordered = sorted(spans)
        for index, (a, b) in enumerate(ordered):
            check(p.start <= a < b <= p.end, "计划使用了已过去或范围外的时间。")
            check(
                (u.due is None or b <= u.due) and b - a <= effective_max(u.policy, p.gap),
                "计划超过截止或单次上限。",
            )
            if b - a < u.policy.minMinutes:
                check(
                    index == len(ordered) - 1 and work == u.need and all(z <= a for _, z in u.kept),
                    "仅最后一次完整收尾允许短于最短时长。",
                )
            window = next((j for left, right, j in u.windows if left <= a and b <= right), None)
            check(window is not None, "请检查可用时间，避开课程、已确定的安排和休息时段。")
            budgets[window] -= b - a
            check(budgets[window] >= 0, "超出每日任务时长。")
            busy.append((a, b))
    busy.sort()
    check(
        all(left[1] + p.gap <= right[0] for left, right in zip(busy, busy[1:])),
        "执行时间重叠或休息间隔不足。",
    )
    for u in p.units.values():
        arranged = u.kept + slots.get(u.key, [])
        if not u.mutable or not arranged:
            continue
        for key in u.before:
            pred = p.units.get(key)
            check(pred and full(pred, slots), "前置步骤尚未完整安排。")
            latest = max((z for _, z in pred.kept + slots.get(key, [])), default=p.start)
            check(latest <= min(a for a, _ in arranged), "后续步骤早于前置步骤。")


def unpack(p: Problem, result: PlanResult) -> Placement:
    if result.baseRevision != p.s.revision or result.requestId != p.request.requestId:
        raise stale()
    check(
        result.solverStatus not in ("UNKNOWN", "INFEASIBLE") or not result.operations,
        "不可用的求解结果含有写入操作。",
    )
    current = {b.id: b for b in p.candidates}
    touched = set()
    for op in result.operations:
        if isinstance(op, CreateBlock):
            b = op.block
            bid = b.id
            check(
                bid not in p.ids
                and b.status == "ACTIVE"
                and b.source == "AI"
                and b.mobility == "MOVABLE"
                and b.revision == 1,
                "新增时段的标识或权限无效。",
            )
            current[bid] = b
        else:
            bid = op.blockId
            b = p.blocks.get(bid)
            check(b and p.can_move(b) and bid in current, "不可修改已开始、已锁定或不在范围内的安排。")
            if b.revision != op.expectedRevision:
                raise stale()
            if isinstance(op, MoveBlock):
                current[bid] = b.model_copy(update={"startAt": op.startAt, "endAt": op.endAt})
            else:
                current.pop(bid)
        check(bid not in touched, "同一时段存在重复操作。")
        touched.add(bid)
    slots: Placement = {}
    for b in current.values():
        check(
            upper(b.startAt) == lower(b.startAt) and upper(b.endAt) == lower(b.endAt),
            "自动安排须为整分钟。",
        )
        slots.setdefault((b.itemId, b.stepId), []).append((lower(b.startAt), lower(b.endAt)))
    return slots


def validate_result(p: Problem, result: PlanResult):
    slots = unpack(p, result)
    if result.solverStatus in ("UNKNOWN", "INFEASIBLE"):
        return
    validate_slots(p, slots)
    remaining = {
        (u.key): max(0, u.need - total(slots.get(u.key, [])))
        for u in p.units.values()
        if u.mutable and (u.need > total(slots.get(u.key, [])) or u.remaining == 0)
    }
    actual = {(r.itemId, r.stepId): r.remainingMinutes for r in result.unscheduled}
    check(actual == remaining and len(actual) == len(result.unscheduled), "未安排工作量遗漏或重复。")


def make_result(p: Problem, slots: Placement, status: str, warning: str = "") -> PlanResult:
    ops = []
    missing = []
    solved = status not in ("UNKNOWN", "INFEASIBLE")
    for key, u in p.units.items():
        if not u.mutable:
            continue
        proposed = sorted(slots.get(key, [])) if solved else []
        existing = u.old.copy()
        remaining = u.need - total(proposed)
        if remaining > 0 or not u.remaining:
            missing.append(
                Unscheduled(
                    itemId=key[0],
                    stepId=key[1],
                    remainingMinutes=max(0, remaining),
                    reason=reason(p, u, slots, status in ("UNKNOWN", "FEASIBLE")),
                )
            )
        if not solved:
            continue
        # Keep exact matches and their reminder identities before pairing moved blocks.
        for b in u.old:
            pair = (lower(b.startAt), lower(b.endAt))
            if pair in proposed and upper(b.startAt) == pair[0] and upper(b.endAt) == pair[1]:
                proposed.remove(pair)
                existing.remove(b)
        for index, (a, z) in enumerate(proposed):
            start, end = exact(a, p.zone), exact(z, p.zone)
            if existing:
                b = min(existing, key=lambda v: abs(lower(v.startAt) - a))
                existing.remove(b)
                ops.append(
                    MoveBlock(
                        op="MOVE_BLOCK",
                        blockId=b.id,
                        expectedRevision=b.revision,
                        startAt=start,
                        endAt=end,
                    )
                )
            else:
                bid = str(uuid5(NAMESPACE_URL, repr((p.request.requestId, key, a, z, index))))
                ops.append(
                    CreateBlock(
                        op="CREATE_BLOCK",
                        block=Block(
                            id=bid,
                            itemId=key[0],
                            stepId=key[1],
                            startAt=start,
                            endAt=end,
                            mobility="MOVABLE",
                            status="ACTIVE",
                            source="AI",
                            revision=1,
                        ),
                    )
                )
        for b in existing:
            ops.append(RemoveBlock(op="REMOVE_BLOCK", blockId=b.id, expectedRevision=b.revision))
    messages = [warning] if warning else []
    if any(b.status == "BLOCKED" for b in p.reserved):
        messages.append("锁定时段和其他安排或前置步骤冲突，已保留原位，请手动核对。")
    actions = []
    for kind, verb in (("CREATE_BLOCK", "新增"), ("MOVE_BLOCK", "移动"), ("REMOVE_BLOCK", "移除")):
        count = sum(o.op == kind for o in ops)
        if count:
            actions.append(f"{verb} {count} 个时段")
    explanation = "，".join(actions) + "。" if actions else "已有时段保持不变。"
    if missing:
        minutes = sum(r.remainingMinutes for r in missing)
        explanation += f"还有 {minutes} 分钟待安排。" if minutes else "还有任务需要补充用时。"
    elif ops:
        explanation += "已避开课程、已确定的安排和休息时间。"
    if not solved:
        explanation = "本次未得到可以应用的新方案，原计划保持不变。"
    result = PlanResult(
        requestId=p.request.requestId,
        baseRevision=p.s.revision,
        solverStatus=status,
        operations=ops,
        unscheduled=missing,
        explanation=explanation,
        warnings=messages,
    )
    validate_result(p, result)
    return result
