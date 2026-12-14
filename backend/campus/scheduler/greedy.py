"""Bounded legal fallback. Prefer exact retained sessions before searching for a new gap."""

from .problem import Problem, PREFERENCE_MINUTES
from .timebox import lower, upper, subtract
from .validate import Placement, coalesce_spans, effective_max, full, make_result, validate_slots
from ..boundary import Failure


def _replace_reserved(reserved: list[tuple[int, int]], old: tuple[int, int], new: tuple[int, int]):
    for idx, span in enumerate(reserved):
        if span == old:
            reserved[idx] = new
            return
    reserved.append(new)


def _extend_existing(
    p: Problem,
    u,
    previous: list[tuple[int, int]],
    reserved: list[tuple[int, int]],
    budgets: list[int],
    after: int,
    limit: int,
    need: int,
) -> int:
    if not previous or need <= 0:
        return need
    cap = effective_max(u.policy, p.gap)
    previous.sort()
    for idx, (pa, pb) in enumerate(previous):
        if need <= 0:
            break
        match = next(((left, right, j) for left, right, j in u.windows if left <= pa and pb <= right), None)
        if match is None or not budgets[match[2]]:
            continue
        left, right, j = match
        hi = min(right, limit)
        lo = max(left, after)
        own = (pa - p.gap, pb + p.gap)
        removed = False
        others = []
        for r in reserved:
            if not removed and r == own:
                removed = True
                continue
            others.append(r)
        new_a, new_b = pa, pb
        # Prefer extending forward in place to preserve the existing start time.
        if new_b < hi and budgets[j] > 0 and cap - (new_b - new_a) > 0:
            free_after = subtract([(new_b, hi)], others)
            if free_after and free_after[0][0] == new_b:
                add = min(free_after[0][1] - new_b, budgets[j], cap - (new_b - new_a), need)
                if add > 0:
                    new_b += add
                    budgets[j] -= add
                    need -= add
        if need > 0 and new_a > lo and budgets[j] > 0 and cap - (new_b - new_a) > 0:
            free_before = subtract([(lo, new_a)], others)
            if free_before and free_before[-1][1] == new_a:
                add = min(new_a - free_before[-1][0], budgets[j], cap - (new_b - new_a), need)
                if add > 0:
                    new_a -= add
                    budgets[j] -= add
                    need -= add
        if (new_a, new_b) != (pa, pb):
            previous[idx] = (new_a, new_b)
            _replace_reserved(reserved, own, (new_a - p.gap, new_b + p.gap))
    if p.gap == 0 and u.policy.splittable:
        previous[:] = coalesce_spans(u, previous, p.gap)
    return need


def greedy(p: Problem):
    slots: Placement = {}
    budgets = [d.budget for d in p.days]
    reserved = []
    todo = {u.key: u for u in p.units.values() if u.mutable}
    # A locked descendant is a real upper bound. Reserve its predecessors
    # before spending their only usable gaps on soft timing preferences.
    limits = {}
    for unit in reversed(list(p.units.values())):
        end = limits.get(unit.key, 10**12)
        bound = (
            min([a for a, _ in unit.kept] + [end - unit.need])
            if unit.key in limits
            else min((a for a, _ in unit.kept), default=10**12)
        )
        if bound < 10**12:
            for parent in unit.before:
                limits[parent] = min(limits.get(parent, 10**12), bound)
    # Keep any still-legal old appointments; a failed placement cannot evict them.
    for u in p.units.values():
        if not p.s.preferences.preserveExistingPlans or not u.mutable or not u.old:
            continue
        prior = coalesce_spans(u, [(lower(b.startAt), upper(b.endAt)) for b in u.old], p.gap)
        if any(z > limits.get(u.key, p.end) for _, z in prior):
            continue
        try:
            validate_slots(p, slots | {u.key: prior})
        except Failure:
            continue
        slots[u.key] = prior
        for a, b in prior:
            reserved.append((a - p.gap, b + p.gap))
            day = next(j for left, right, j in u.windows if left <= a and b <= right)
            budgets[day] -= b - a
    while todo:
        ready = [u for u in todo.values() if all(k not in todo for k in u.before)]
        if not ready:
            break
        u = min(
            ready,
            key=lambda u: (
                limits.get(u.key, 10**12),
                -u.score,
                u.due or 10**12,
                u.key[0],
                u.key[1] or "",
            ),
        )
        del todo[u.key]
        if any(k not in p.units or not full(p.units[k], slots) for k in u.before):
            continue
        after = max((z for k in u.before for _, z in p.units[k].kept + slots.get(k, [])), default=p.start)
        previous = slots.setdefault(u.key, [])
        need = u.need - sum(b - a for a, b in previous)
        cap = effective_max(u.policy, p.gap)
        if not u.policy.splittable and (u.kept or need > cap):
            continue
        need = _extend_existing(
            p, u, previous, reserved, budgets, after, limits.get(u.key, p.end), need
        )
        while need > 0:
            choices = []
            for left, right, j in u.windows:
                right = min(right, limits.get(u.key, p.end))
                if right <= max(after, left) or not budgets[j]:
                    continue
                free = subtract([(max(after, left), right)], reserved)
                for a, b in (
                    (start, end)
                    for lo, end in free
                    for start in sorted({lo, *(x for x, _, _ in p.days[j].preferred if lo < x < end)})
                ):
                    max_len = min(b - a, budgets[j], cap, need)
                    if not u.policy.splittable and max_len < need:
                        continue
                    if max_len < min(u.policy.minMinutes, need):
                        continue
                    if max_len < u.policy.minMinutes and any(z > a for _, z in previous + u.kept):
                        continue
                    # Long work benefits from fewer starts. Do not strand a tiny final
                    # portion when the current gap can absorb it.
                    target = (
                        cap
                        if (u.policy.splittable and p.gap == 0) or need >= 2 * u.policy.preferredMinutes
                        else u.policy.preferredMinutes
                    )
                    length = need if max_len >= need else min(max_len, target)
                    if 0 < need - length < u.policy.minMinutes and length >= 2 * u.policy.minMinutes:
                        length = need - u.policy.minMinutes
                    pref = max(
                        (w for x, y, w in p.days[j].preferred if x <= a and a + length <= y), default=0
                    )
                    split_penalty = 3600 if length < need <= cap else 0
                    choices.append(
                        (
                            a
                            - (0 if u.key in limits else PREFERENCE_MINUTES * pref)
                            + split_penalty
                            + ((a - p.start) // 5 if u.early else 0),
                            abs(u.policy.preferredMinutes - length),
                            a,
                            length,
                            j,
                        )
                    )
            if not choices:
                break
            _, _, a, length, j = min(choices)
            previous.append((a, a + length))
            reserved.append((a - p.gap, a + length + p.gap))
            budgets[j] -= length
            need -= length
        if previous and p.gap == 0 and u.policy.splittable:
            previous[:] = coalesce_spans(u, previous, p.gap)
    try:
        return make_result(p, slots, "FALLBACK", "本次使用确定性快速规划，未证明全局最优。")
    except Failure:
        return make_result(p, {}, "UNKNOWN", "请核对已锁定时段和前置依赖。")
