"""Lexicographic CP-SAT. Every incumbent is checked again outside the solver."""

from __future__ import annotations

import time

from ortools.sat.python import cp_model as cp

from ..boundary import Failure
from ..dto import PlanRequest, PlanResult
from .constraints import ScheduleModel, prior_spans, session_count
from .greedy import greedy
from .problem import PREFERENCE_MINUTES, Problem, Unit
from .validate import (
    Placement,
    coalesce_spans,
    make_result,
    total,
    unpack,
    validate_slots,
)


def _coalesce_all(p: Problem, slots: Placement) -> Placement:
    return {
        k: coalesce_spans(p.units[k], spans, p.gap) if k in p.units else sorted(spans)
        for k, spans in slots.items()
    }


def _session_cost(problem: Problem, unit: Unit, start: int, end: int) -> int:
    delay = start - problem.start
    cost = 3600 + 2 * abs(unit.policy.preferredMinutes - (end - start)) + delay + 15 * int(start % 5 != 0)
    if unit.early:
        cost += delay // 5
    for day in problem.days:
        if day.start <= start < day.end:
            weight = max(
                (w for left, right, w in day.preferred if left <= start and end <= right), default=0
            )
            return cost - PREFERENCE_MINUTES * weight
    return cost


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
        old = prior_spans(p, u)
        for pos, (oa, ob) in enumerate(old):
            if pos < len(times):
                a, b = times[pos]
                if not (a <= oa and b >= ob):
                    displaced += 1
                shift += 2 * abs(a - oa) + abs(b - ob)
            else:
                displaced += 1
        displaced += max(0, len(times) - len(old))
        comfort += sum(_session_cost(p, u, start, end) for start, end in times)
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
    counts = {k: session_count(u) for k, u in p.units.items()}
    # Avoid scheduling an unbounded number of optional intervals on a single HTTP request.
    if sum(counts.values()) > 180 or sum(counts[k] * len(u.windows) for k, u in p.units.items()) > 12000:
        return greedy(p)
    until = time.monotonic() + seconds
    seed = greedy(p)
    baseline = unpack(p, seed) if seed.solverStatus == "FALLBACK" else None
    # A legal complete assignment proves the first two upper bounds without
    # making CP-SAT rediscover them. Incomplete incumbents are never frozen.
    covered = baseline is not None and not seed.unscheduled
    schedule = ScheduleModel(p, counts, covered)
    if not schedule.link_dependencies():
        return make_result(p, {}, "INFEASIBLE")
    best, status = _optimize(schedule, baseline, until)
    if status == "INFEASIBLE":
        return make_result(p, {}, status, "请检查保留时段与前置步骤。")
    return _choose_result(p, seed, baseline, best, status)


def _choose_result(
    p: Problem,
    seed: PlanResult,
    baseline: Placement | None,
    best: Placement | None,
    status: str,
) -> PlanResult:
    if best is None:
        return seed
    best = _coalesce_all(p, best)
    if status == "FEASIBLE":
        old = {k: prior_spans(p, u) for k, u in p.units.items() if u.mutable and u.old}
        try:
            validate_slots(p, old)
            if _quality(p, old) > _quality(p, best):
                best = old
        except Failure:
            # The previous placement is no longer legal under this snapshot.
            pass
        if baseline is not None and _quality(p, baseline) > _quality(p, best):
            return seed
    return make_result(p, best, status)


def _optimize(
    schedule: ScheduleModel, baseline: Placement | None, until: float
) -> tuple[Placement | None, str]:
    p, model, sessions = schedule.problem, schedule.model, schedule.sessions
    # Freeze a layer only after proven optimality. A timeout returns the last feasible incumbent.
    best = None
    status = "OPTIMAL"
    if baseline is not None:
        _hint(model, sessions, baseline, p)
    for terms, maximize in schedule.objectives():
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
            return None, "INFEASIBLE"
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
    return best, status
