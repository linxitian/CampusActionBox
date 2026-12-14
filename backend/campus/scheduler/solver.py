"""Lexicographic CP-SAT. Every incumbent is checked again outside the solver."""

from __future__ import annotations

import math
import time
from collections import defaultdict
from dataclasses import dataclass
from ortools.sat.python import cp_model as cp

from ..dto import PlanRequest
from ..boundary import Failure
from .problem import Key, Problem, PREFERENCE_MINUTES
from .timebox import lower
from .validate import (
    Placement,
    coalesce_spans,
    effective_max,
    make_result,
    validate_slots,
    total,
    unpack,
)
from .greedy import greedy


@dataclass
class Session:
    active: cp.IntVar
    start: cp.IntVar
    length: cp.IntVar
    end: cp.IntVar


def _count(u) -> int:
    if not u.need or not u.mutable or not u.windows or not u.policy.splittable and u.kept:
        return 0
    if not u.policy.splittable:
        return int(u.need <= u.policy.maxMinutes)
    return math.ceil(u.need / u.policy.minMinutes)


def _base_old(p: Problem, u) -> list[tuple[int, int]]:
    return coalesce_spans(u, [(lower(b.startAt), lower(b.endAt)) for b in u.old], p.gap)


def _coalesce_all(p: Problem, slots: Placement) -> Placement:
    return {
        k: coalesce_spans(p.units[k], spans, p.gap) if k in p.units else sorted(spans)
        for k, spans in slots.items()
    }


def _quality(p: Problem, slots: Placement) -> tuple[int, ...]:
    complete = placed = displaced = shift = comfort = 0
    for k, u in p.units.items():
        if not u.mutable:
            continue
        times = sorted(slots.get(k, []))
        minutes = total(times)
        if minutes == u.need and u.remaining:
            complete += 1 + u.score
        placed += minutes * (1 + u.score)
        old = _base_old(p, u)
        for pos, (oa, ob) in enumerate(old):
            if pos < len(times):
                a, b = times[pos]
                if not (a <= oa and b >= ob):
                    displaced += 1
                shift += 2 * abs(a - oa) + abs(b - ob)
            else:
                displaced += 1
        displaced += max(0, len(times) - len(old))
        for a, b in times:
            comfort += (
                3600 + 2 * abs(u.policy.preferredMinutes - (b - a)) + (a - p.start) + 15 * int(a % 5 != 0)
            )
            if u.early:
                comfort += (a - p.start) // 5
            for d in p.days:
                if d.start <= a < d.end:
                    comfort -= PREFERENCE_MINUTES * max(
                        (w for left, right, w in d.preferred if left <= a and b <= right), default=0
                    )
                    break
    if p.s.preferences.preserveExistingPlans:
        return complete, placed, -displaced, -shift, -comfort
    return complete, placed, -comfort, -displaced, -shift


def _hint(model, sessions, slots, p):
    model.clear_hints()
    for key, group in sessions.items():
        before = sorted(slots.get(key, []))
        for j, x in enumerate(group):
            a, z = before[j] if j < len(before) else (p.start, p.start)
            model.add_hint(x.active, int(j < len(before)))
            model.add_hint(x.start, a - p.start)
            model.add_hint(x.end, z - p.start)
            model.add_hint(x.length, z - a)


def solve(request: PlanRequest, seconds: float | None = None, *, force_fallback: bool = False):
    return solve_problem(Problem(request), seconds, force_fallback=force_fallback)


def solve_problem(p: Problem, seconds: float | None = None, *, force_fallback: bool = False):
    request = p.request
    if seconds is None:
        seconds = 10 if request.reason in ("INITIAL", "MANUAL") else 3
    if force_fallback or seconds <= 0:
        return greedy(p)
    counts = {k: _count(u) for k, u in p.units.items()}
    # Avoid scheduling an unbounded number of optional intervals on a single HTTP request.
    if sum(counts.values()) > 180 or sum(counts[k] * len(u.windows) for k, u in p.units.items()) > 12000:
        return greedy(p)
    until = time.monotonic() + seconds
    seed = greedy(p)
    baseline = unpack(p, seed) if seed.solverStatus == "FALLBACK" else None
    # A legal complete assignment proves the first two upper bounds without
    # making CP-SAT rediscover them. Incomplete incumbents are never frozen.
    covered = baseline is not None and not seed.unscheduled
    model = cp.CpModel()
    sessions: dict[Key, list[Session]] = defaultdict(list)
    done = {}
    budget = defaultdict(list)
    intervals = []
    complete = []
    minutes = []
    changes = []
    comfort = []
    span = p.end - p.start
    change_weight = 3 * span * max(1, sum(counts.values())) + 1
    for key, u in p.units.items():
        n = counts[key]
        policy = u.policy
        cap = min(effective_max(policy, p.gap), u.need)
        prior_spans = _base_old(p, u)
        for pos in range(n):
            on = model.new_bool_var("")
            a = model.new_int_var(0, span, "")
            b = model.new_int_var(0, span, "")
            length = model.new_int_var(0, cap, "")
            model.add(b == a + length)
            model.add(length >= 1).only_enforce_if(on)
            model.add(a == 0).only_enforce_if(~on)
            model.add(length == 0).only_enforce_if(~on)
            if not policy.splittable:
                model.add(length == u.need).only_enforce_if(on)
            if sessions[key]:
                prior = sessions[key][-1]
                model.add(on <= prior.active)
                model.add(a >= prior.end + p.gap).only_enforce_if(on)
                model.add(prior.length >= policy.minMinutes).only_enforce_if(on)
            intervals.append(model.new_optional_interval_var(a, length + p.gap, b + p.gap, on, ""))
            sessions[key].append(Session(on, a, length, b))
            chosen = []
            flags = defaultdict(list)
            for left, right, j in u.windows:
                if not p.days[j].budget or right - left < min(u.need, 1 if policy.splittable else u.need):
                    continue
                flag = model.new_bool_var("")
                model.add(a >= left - p.start).only_enforce_if(flag)
                model.add(b <= right - p.start).only_enforce_if(flag)
                chosen.append(flag)
                flags[j].append(flag)
            model.add(sum(chosen) == on)
            for j, choices in flags.items():
                use = model.new_bool_var("")
                model.add(use == sum(choices))
                work = model.new_int_var(0, cap, "")
                model.add(work == length).only_enforce_if(use)
                model.add(work == 0).only_enforce_if(~use)
                budget[j].append(work)
                rewards = []
                for left, right, weight in p.days[j].preferred:
                    reward = model.new_bool_var("")
                    model.add(reward <= use)
                    model.add(a >= left - p.start).only_enforce_if(reward)
                    model.add(b <= right - p.start).only_enforce_if(reward)
                    rewards.append(reward)
                    comfort.append(-PREFERENCE_MINUTES * weight * reward)
                # At most one matching reward per session: minimization picks the maximum.
                if len(rewards) > 1:
                    model.add_at_most_one(rewards)
            if pos < len(prior_spans):
                oa, ob = prior_spans[pos]
                da = model.new_int_var(0, span, "")
                dz = model.new_int_var(0, span, "")
                model.add_abs_equality(da, a - (oa - p.start) * on)
                model.add_abs_equality(dz, b - (ob - p.start) * on)
                displaced = model.new_bool_var("")
                model.add(on == 1).only_enforce_if(~displaced)
                model.add(a <= oa - p.start).only_enforce_if(~displaced)
                model.add(b >= ob - p.start).only_enforce_if(~displaced)
                changes.extend([displaced * change_weight, 2 * da, dz])
            else:
                changes.append(on * change_weight)
            mismatch = model.new_int_var(0, 1440, "")
            model.add_abs_equality(mismatch, length - policy.preferredMinutes * on)
            offset = model.new_int_var(0, 4, "")
            model.add_modulo_equality(offset, a + p.start, 5)
            off_grid = model.new_bool_var("")
            model.add(offset == 0).only_enforce_if(~off_grid)
            # Minute-exact starts stay available for true non-grid boundaries and narrow slots.
            comfort.extend([3600 * on, 2 * mismatch, 15 * off_grid, a])
            if u.early:
                # A small preference for an earlier start, after coverage and stability.
                delay = model.new_int_var(0, span // 5, "")
                model.add_division_equality(delay, a, 5)
                comfort.append(delay)
        weight = u.score + 1
        used = sum(x.length for x in sessions[key])
        model.add(used <= u.need)
        finished = model.new_bool_var("")
        done[key] = finished
        if not u.remaining:
            model.add(finished == 0)
        else:
            model.add(used == u.need).only_enforce_if(finished)
            model.add(used < u.need).only_enforce_if(~finished)
        if covered and u.mutable:
            model.add(finished == 1)
        for x in sessions[key]:
            model.add(x.length >= policy.minMinutes).only_enforce_if([x.active, ~finished])
            if u.kept:
                short = model.new_bool_var("")
                model.add(x.length >= policy.minMinutes).only_enforce_if(~short)
                model.add(x.start >= max(z for _, z in u.kept) - p.start).only_enforce_if(
                    [x.active, short]
                )
        if u.mutable:
            complete.append(weight * finished)
            minutes.append(weight * used)
    model.add_no_overlap(intervals)
    for j, work in budget.items():
        model.add(sum(work) <= p.days[j].budget)
    for k, u in p.units.items():
        if not u.mutable:
            continue
        for parent in u.before:
            if parent not in p.units:
                for x in sessions[k]:
                    model.add(x.active == 0)
                if u.kept:
                    return make_result(p, {}, "INFEASIBLE")
                continue
            prior = p.units[parent]
            latest = max((z - p.start for _, z in prior.kept), default=0)
            if u.kept:
                first = min(a - p.start for a, _ in u.kept)
                model.add(done[parent] == 1)
                model.add(latest <= first)
                for x in sessions[parent]:
                    model.add(x.end <= first).only_enforce_if(x.active)
            if sessions[k]:
                child = sessions[k][0]
                model.add(done[parent] >= child.active)
                model.add(child.start >= latest).only_enforce_if(child.active)
                for x in sessions[parent]:
                    model.add(child.start >= x.end).only_enforce_if([child.active, x.active])

    # Freeze a layer only after proven optimality. A timeout returns the last feasible incumbent.
    best = None
    status = "OPTIMAL"
    layers = [] if covered else [(complete, True), (minutes, True)]
    final = [(changes, False), (comfort, False)]
    if not p.s.preferences.preserveExistingPlans:
        final.reverse()
    if baseline is not None:
        _hint(model, sessions, baseline, p)
    for terms, maximize in layers + final:
        left = until - time.monotonic()
        if left <= 0:
            status = "FEASIBLE"
            break
        expr = sum(terms)
        if maximize:
            model.maximize(expr)
        else:
            model.minimize(expr)
        solver = cp.CpSolver()
        solver.parameters.max_time_in_seconds = left
        solver.parameters.num_search_workers = 1
        solver.parameters.random_seed = 0
        outcome = solver.solve(model)
        if outcome == cp.INFEASIBLE:
            return make_result(p, {}, "INFEASIBLE", "请检查保留时段与前置步骤。")
        if outcome == cp.MODEL_INVALID:
            raise Failure(422, "SOLVER_INPUT", "求解器无法接受当前约束。")
        if outcome not in (cp.OPTIMAL, cp.FEASIBLE):
            status = "FEASIBLE"
            break
        best = {
            key: [
                (solver.value(x.start) + p.start, solver.value(x.end) + p.start)
                for x in rows
                if solver.value(x.active)
            ]
            for key, rows in sessions.items()
            if p.units[key].mutable
        }
        if outcome == cp.FEASIBLE:
            status = "FEASIBLE"
            break
        model.add(expr == solver.value(expr))
        _hint(model, sessions, best, p)
    if best is None:
        return seed
    best = _coalesce_all(p, best)
    if status == "FEASIBLE":
        old = {k: _base_old(p, u) for k, u in p.units.items() if u.mutable and u.old}
        try:
            validate_slots(p, old)
            if _quality(p, old) > _quality(p, best):
                best = old
        except Failure:
            pass
        if baseline is not None and _quality(p, baseline) > _quality(p, best):
            return seed
    return make_result(p, best, status)
