"""CP-SAT constraints and objective terms for a checked scheduling problem."""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

from ortools.sat.python import cp_model as cp

from .problem import PREFERENCE_MINUTES, Key, Problem, Unit
from .timebox import Span, lower
from .validate import coalesce_spans, effective_max


@dataclass
class Session:
    active: cp.IntVar
    start: cp.IntVar
    length: cp.IntVar
    end: cp.IntVar


def session_count(unit: Unit) -> int:
    if not unit.need or not unit.mutable or not unit.windows or not unit.policy.splittable and unit.kept:
        return 0
    if not unit.policy.splittable:
        return int(unit.need <= unit.policy.maxMinutes)
    return math.ceil(unit.need / unit.policy.minMinutes)


def prior_spans(problem: Problem, unit: Unit) -> list[tuple[int, int]]:
    return coalesce_spans(
        unit, [(lower(block.startAt), lower(block.endAt)) for block in unit.old], problem.gap
    )


class ScheduleModel:
    def __init__(self, problem: Problem, counts: dict[Key, int], covered: bool):
        self.problem = problem
        self.covered = covered
        self.model = cp.CpModel()
        self.sessions: dict[Key, list[Session]] = defaultdict(list)
        self.done: dict[Key, cp.IntVar] = {}
        self.budget: dict[int, list[cp.IntVar]] = defaultdict(list)
        self.intervals: list[cp.IntervalVar] = []
        self.complete: list[cp.LinearExpr] = []
        self.minutes: list[cp.LinearExpr] = []
        self.changes: list[cp.LinearExpr] = []
        self.comfort: list[cp.LinearExpr] = []
        self.span = problem.end - problem.start
        self.change_weight = 3 * self.span * max(1, sum(counts.values())) + 1
        for key, unit in problem.units.items():
            prior = prior_spans(problem, unit)
            cap = min(effective_max(unit.policy, problem.gap), unit.need)
            for pos in range(counts[key]):
                session = self._add_session(unit, cap)
                self._choose_window(unit, session, cap)
                self._session_cost(unit, session, prior[pos] if pos < len(prior) else None)
            self._require_workload(unit)
        self.model.add_no_overlap(self.intervals)
        for day, amounts in self.budget.items():
            self.model.add(sum(amounts) <= problem.days[day].budget)

    def _add_session(self, unit: Unit, cap: int) -> Session:
        model, problem = self.model, self.problem
        key, policy = unit.key, unit.policy
        active = model.new_bool_var("")
        start = model.new_int_var(0, self.span, "")
        end = model.new_int_var(0, self.span, "")
        length = model.new_int_var(0, cap, "")
        model.add(end == start + length)
        model.add(length >= 1).only_enforce_if(active)
        model.add(start == 0).only_enforce_if(~active)
        model.add(length == 0).only_enforce_if(~active)
        if not policy.splittable:
            model.add(length == unit.need).only_enforce_if(active)
        if self.sessions[key]:
            prior = self.sessions[key][-1]
            model.add(active <= prior.active)
            model.add(start >= prior.end + problem.gap).only_enforce_if(active)
            model.add(prior.length >= policy.minMinutes).only_enforce_if(active)
        self.intervals.append(
            model.new_optional_interval_var(start, length + problem.gap, end + problem.gap, active, "")
        )
        session = Session(active, start, length, end)
        self.sessions[key].append(session)
        return session

    def _choose_window(self, unit: Unit, session: Session, cap: int) -> None:
        model, problem = self.model, self.problem
        active, start, length, end = session.active, session.start, session.length, session.end
        chosen = []
        flags = defaultdict(list)
        for left, right, j in unit.windows:
            if not problem.days[j].budget or right - left < min(
                unit.need, 1 if unit.policy.splittable else unit.need
            ):
                continue
            flag = model.new_bool_var("")
            model.add(start >= left - problem.start).only_enforce_if(flag)
            model.add(end <= right - problem.start).only_enforce_if(flag)
            chosen.append(flag)
            flags[j].append(flag)
        model.add(sum(chosen) == active)
        for j, choices in flags.items():
            use = model.new_bool_var("")
            model.add(use == sum(choices))
            work = model.new_int_var(0, cap, "")
            model.add(work == length).only_enforce_if(use)
            model.add(work == 0).only_enforce_if(~use)
            self.budget[j].append(work)
            rewards = []
            for left, right, weight in problem.days[j].preferred:
                reward = model.new_bool_var("")
                model.add(reward <= use)
                model.add(start >= left - problem.start).only_enforce_if(reward)
                model.add(end <= right - problem.start).only_enforce_if(reward)
                rewards.append(reward)
                self.comfort.append(-PREFERENCE_MINUTES * weight * reward)
            # At most one matching reward per session: minimization picks the maximum.
            if len(rewards) > 1:
                model.add_at_most_one(rewards)

    def _session_cost(self, unit: Unit, session: Session, old: Span | None) -> None:
        model, problem = self.model, self.problem
        active, start, length, end = session.active, session.start, session.length, session.end
        if old is not None:
            old_start, old_end = old
            start_delta = model.new_int_var(0, self.span, "")
            end_delta = model.new_int_var(0, self.span, "")
            model.add_abs_equality(start_delta, start - (old_start - problem.start) * active)
            model.add_abs_equality(end_delta, end - (old_end - problem.start) * active)
            displaced = model.new_bool_var("")
            model.add(active == 1).only_enforce_if(~displaced)
            model.add(start <= old_start - problem.start).only_enforce_if(~displaced)
            model.add(end >= old_end - problem.start).only_enforce_if(~displaced)
            self.changes.extend([displaced * self.change_weight, 2 * start_delta, end_delta])
        else:
            self.changes.append(active * self.change_weight)
        mismatch = model.new_int_var(0, 1440, "")
        model.add_abs_equality(mismatch, length - unit.policy.preferredMinutes * active)
        offset = model.new_int_var(0, 4, "")
        model.add_modulo_equality(offset, start + problem.start, 5)
        off_grid = model.new_bool_var("")
        model.add(offset == 0).only_enforce_if(~off_grid)
        # Minute-exact starts stay available for true non-grid boundaries and narrow slots.
        self.comfort.extend([3600 * active, 2 * mismatch, 15 * off_grid, start])
        if unit.early:
            # A small preference for an earlier start, after coverage and stability.
            delay = model.new_int_var(0, self.span // 5, "")
            model.add_division_equality(delay, start, 5)
            self.comfort.append(delay)

    def _require_workload(self, unit: Unit) -> None:
        model, problem = self.model, self.problem
        key, policy = unit.key, unit.policy
        weight = unit.score + 1
        used = sum(x.length for x in self.sessions[key])
        model.add(used <= unit.need)
        finished = model.new_bool_var("")
        self.done[key] = finished
        if not unit.remaining:
            model.add(finished == 0)
        else:
            model.add(used == unit.need).only_enforce_if(finished)
            model.add(used < unit.need).only_enforce_if(~finished)
        if self.covered and unit.mutable:
            model.add(finished == 1)
        for x in self.sessions[key]:
            model.add(x.length >= policy.minMinutes).only_enforce_if([x.active, ~finished])
            if unit.kept:
                short = model.new_bool_var("")
                model.add(x.length >= policy.minMinutes).only_enforce_if(~short)
                model.add(x.start >= max(z for _, z in unit.kept) - problem.start).only_enforce_if(
                    [x.active, short]
                )
        if unit.mutable:
            self.complete.append(weight * finished)
            self.minutes.append(weight * used)

    def link_dependencies(self) -> bool:
        for unit in self.problem.units.values():
            if not unit.mutable:
                continue
            for parent in unit.before:
                if parent not in self.problem.units:
                    for session in self.sessions[unit.key]:
                        self.model.add(session.active == 0)
                    if unit.kept:
                        return False
                else:
                    self._precedence(parent, unit)
        return True

    def _precedence(self, parent: Key, unit: Unit) -> None:
        prior = self.problem.units[parent]
        latest = max((end - self.problem.start for _, end in prior.kept), default=0)
        if unit.kept:
            first = min(start - self.problem.start for start, _ in unit.kept)
            self.model.add(self.done[parent] == 1)
            self.model.add(latest <= first)
            for session in self.sessions[parent]:
                self.model.add(session.end <= first).only_enforce_if(session.active)
        if self.sessions[unit.key]:
            child = self.sessions[unit.key][0]
            self.model.add(self.done[parent] >= child.active)
            self.model.add(child.start >= latest).only_enforce_if(child.active)
            for session in self.sessions[parent]:
                self.model.add(child.start >= session.end).only_enforce_if([child.active, session.active])

    def objectives(self) -> list[tuple[list[cp.LinearExpr], bool]]:
        layers = [] if self.covered else [(self.complete, True), (self.minutes, True)]
        final = [(self.changes, False), (self.comfort, False)]
        if not self.problem.s.preferences.preserveExistingPlans:
            final.reverse()
        return layers + final
