import type { PlanRequest, PlanResult, ScheduleOperation } from './Contracts'
import { iso, ms, MINUTE, at } from './Time'
import type { Span } from './Availability'
import { minutes, padded, span, subtract } from './Availability'
import type { Allocation, Problem, Unit, Window } from './PlanProblem'
import { buildProblem, effectiveMax, readyAt } from './PlanProblem'
import { validateAllocation, unscheduled } from './PlanValidation'

function coalesceSpans(unit: Unit, spans: Span[], gap: number): Span[] {
  const ordered = spans.slice().sort((a, b) => a.start - b.start)
  if (!ordered.length || gap !== 0 || !unit.policy.splittable) return ordered
  const cap = effectiveMax(unit.policy, gap) * MINUTE
  const merged: Span[] = []
  for (const r of ordered) {
    const prev = merged.length ? merged[merged.length - 1] : undefined
    if (
      prev &&
      prev.end === r.start &&
      r.end - prev.start <= cap &&
      unit.windows.some((window) => window.start <= prev.start && r.end <= window.end)
    ) {
      merged[merged.length - 1] = { start: prev.start, end: r.end }
    } else merged.push({ start: r.start, end: r.end })
  }
  return merged
}

function planChanges(problem: Problem, data: Allocation): ScheduleOperation[] {
  const operations: ScheduleOperation[] = []
  const taken = new Set(problem.request.snapshot.blocks.map((b) => b.id))
  let ordinal = 0
  for (const unit of problem.units.values()) {
    if (!unit.mutable) continue
    const before = unit.old.slice()
    const next = (data.get(unit.key) ?? []).slice().sort((a, b) => a.start - b.start)
    for (let j = next.length - 1; j >= 0; j--) {
      const r = next[j]
      const n = before.findIndex((b) => ms(b.startAt) === r.start && ms(b.endAt) === r.end)
      if (n !== -1) {
        before.splice(n, 1)
        next.splice(j, 1)
      }
    }
    for (const r of next) {
      const b = before.shift()
      if (b)
        operations.push({
          op: 'MOVE_BLOCK',
          blockId: b.id,
          expectedRevision: b.revision,
          startAt: iso(r.start),
          endAt: iso(r.end)
        })
      else {
        let id: string
        do {
          id = problem.request.requestId.slice(0, 100) + '-local-' + ordinal++
        } while (taken.has(id))
        taken.add(id)
        operations.push({
          op: 'CREATE_BLOCK',
          block: {
            id,
            itemId: unit.itemId,
            stepId: unit.stepId,
            startAt: iso(r.start),
            endAt: iso(r.end),
            mobility: 'MOVABLE',
            source: 'AI',
            status: 'ACTIVE',
            revision: 1
          }
        })
      }
    }
    for (const b of before) operations.push({ op: 'REMOVE_BLOCK', blockId: b.id, expectedRevision: b.revision })
  }
  return operations
}

function lockLimits(problem: Problem): Map<string, number> {
  const limits = new Map<string, number>()
  for (const unit of Array.from(problem.units.values()).reverse()) {
    if (!unit.mutable) continue
    const before = Math.min(
      (limits.get(unit.key) ?? Infinity) - unit.need * MINUTE,
      ...unit.kept.map((r) => r.start)
    )
    if (before !== Infinity)
      for (const parent of unit.parents) limits.set(parent, Math.min(limits.get(parent) ?? Infinity, before))
  }
  return limits
}

interface Search {
  problem: Problem
  limits: Map<string, number>
  data: Allocation
  budgets: number[]
  busy: Span[]
}

interface Candidate {
  range: Span
  window: Window
  score: number
}

function replaceBusy(busy: Span[], old: Span, next: Span): void {
  const index = busy.findIndex((r) => r.start === old.start && r.end === old.end)
  if (index >= 0) busy[index] = next
  else busy.push(next)
}
function extendExisting(search: Search, unit: Unit, after: number, need: number): number {
  const { problem, data, budgets, busy, limits } = search
  const existing = data.get(unit.key) ?? []
  const limit = limits.get(unit.key) ?? Infinity
  if (!existing.length || need <= 0) return need
  const cap = effectiveMax(unit.policy, problem.gap)
  existing.sort((a, b) => a.start - b.start)
  for (let i = 0; i < existing.length && need > 0; i++) {
    const cur = existing[i]
    const window = unit.windows.find((v) => v.start <= cur.start && cur.end <= v.end)
    if (!window || !budgets[window.day]) continue
    const hi = Math.min(window.end, limit),
      lo = Math.max(window.start, after)
    const own = padded(cur, problem.gap)
    let dropped = false
    const others = busy.filter((r) => {
      if (!dropped && r.start === own.start && r.end === own.end) {
        dropped = true
        return false
      }
      return true
    })
    let left = cur.start,
      right = cur.end
    const used = (): number => Math.round((right - left) / MINUTE)
    if (right < hi && budgets[window.day] > 0 && cap - used() > 0) {
      const freeAfter = subtract([{ start: right, end: hi }], others)
      if (freeAfter.length && freeAfter[0].start === right) {
        const add = Math.min(
          Math.floor((freeAfter[0].end - right) / MINUTE),
          budgets[window.day],
          cap - used(),
          need
        )
        if (add > 0) {
          right += add * MINUTE
          budgets[window.day] -= add
          need -= add
        }
      }
    }
    if (need > 0 && left > lo && budgets[window.day] > 0 && cap - used() > 0) {
      const freeBefore = subtract([{ start: lo, end: left }], others)
      const tail = freeBefore.length ? freeBefore[freeBefore.length - 1] : undefined
      if (tail && tail.end === left) {
        const add = Math.min(Math.floor((left - tail.start) / MINUTE), budgets[window.day], cap - used(), need)
        if (add > 0) {
          left -= add * MINUTE
          budgets[window.day] -= add
          need -= add
        }
      }
    }
    if (left !== cur.start || right !== cur.end) {
      existing[i] = { start: left, end: right }
      replaceBusy(busy, own, padded(existing[i], problem.gap))
    }
  }
  if (problem.gap === 0 && unit.policy.splittable)
    data.set(unit.key, coalesceSpans(unit, existing, problem.gap))
  return need
}

function bestSlot(search: Search, unit: Unit, after: number, need: number): Candidate | undefined {
  const { problem, limits, data, budgets, busy } = search
  const policy = unit.policy
  const cap = effectiveMax(policy, problem.gap)
  let best: Candidate | undefined
  for (const window of unit.windows) {
    const end = Math.min(window.end, limits.get(unit.key) ?? Infinity)
    if (end <= Math.max(window.start, after) || !budgets[window.day]) continue
    const ranges = subtract([{ start: Math.max(window.start, after), end }], busy)
    const d = problem.days[window.day],
      tz = problem.request.snapshot.preferences.timezone
    const prefs = d.preferred.map((q) => ({
      start: at(d.date, q.startMinute, tz),
      end: at(d.date, q.endMinute, tz),
      weight: q.weight
    }))
    for (const piece of ranges) {
      const first = Math.ceil(piece.start / MINUTE) * MINUTE
      const starts = new Set([first, ...prefs.map((q) => q.start).filter((a) => a > first && a < piece.end)])
      for (const start of starts) {
        const max = Math.min(Math.floor((piece.end - start) / MINUTE), budgets[window.day], cap, need)
        if (max < Math.min(policy.minMinutes, need) || (!policy.splittable && max < need)) continue
        if (max < policy.minMinutes && (data.get(unit.key) ?? []).concat(unit.kept).some((v) => v.end > start))
          continue
        const target =
          (policy.splittable && problem.gap === 0) || need >= 2 * policy.preferredMinutes
            ? cap
            : policy.preferredMinutes
        let length = max >= need ? need : Math.min(max, target)
        if (need > length && need - length < policy.minMinutes && length >= 2 * policy.minMinutes)
          length = need - policy.minMinutes
        const r = { start, end: start + length * MINUTE }
        const preferred = prefs
          .filter((q) => q.start <= start && q.end >= r.end)
          .reduce((n, q) => Math.max(n, q.weight), 0)
        const score =
          (start - problem.start) / MINUTE -
          (limits.has(unit.key) ? 0 : 15 * preferred) +
          (length < need && need <= cap ? 3600 : 0)
        if (!best || score < best.score || (score === best.score && start < best.range.start))
          best = { range: r, window: window, score }
      }
    }
  }
  return best
}

export function greedy(
  problem: Problem,
  preserve = problem.request.snapshot.preferences.preserveExistingPlans
): Allocation {
  const limits = lockLimits(problem)
  const data: Allocation = new Map()
  const budgets = problem.days.map((d) => d.budget)
  const busy: Span[] = []
  function reserve(unit: Unit, r: Span, window: Window): void {
    const list = data.get(unit.key) ?? []
    list.push(r)
    data.set(unit.key, list)
    budgets[window.day] -= minutes([r])
    busy.push(padded(r, problem.gap))
  }
  const search: Search = { problem, limits, data, budgets, busy }
  for (const unit of problem.units.values()) {
    if (!preserve || !unit.mutable || !unit.old.length) continue
    const prior = coalesceSpans(unit, unit.old.map(span), problem.gap)
    if (prior.some((r) => r.start < readyAt(problem, unit, data) || r.end > (limits.get(unit.key) ?? Infinity)))
      continue
    const attempt = new Map(data)
    attempt.set(unit.key, prior)
    try {
      validateAllocation(problem, attempt, false)
      for (const r of prior)
        reserve(unit, r, unit.windows.find((window) => window.start <= r.start && r.end <= window.end)!)
    } catch (_) {
      // Unusable old plan is left out. Only a fully validated replacement can be committed.
    }
  }
  const pending = new Set(
    Array.from(problem.units.values())
      .filter((unit) => unit.mutable)
      .map((unit) => unit.key)
  )
  while (pending.size) {
    const candidates = Array.from(pending)
      .map((id) => problem.units.get(id)!)
      .filter((unit) => unit.parents.every((id) => !pending.has(id)))
    candidates.sort(
      (a, b) =>
        (limits.get(a.key) ?? Infinity) - (limits.get(b.key) ?? Infinity) ||
        b.priority - a.priority ||
        a.due - b.due ||
        a.key.localeCompare(b.key)
    )
    if (!candidates.length) break
    const unit = candidates[0]
    pending.delete(unit.key)
    const after = readyAt(problem, unit, data)
    const policy = unit.policy
    const cap = effectiveMax(policy, problem.gap)
    if (!policy.splittable && (unit.kept.length || unit.need > cap)) continue
    let need = unit.need - minutes(data.get(unit.key) ?? [])
    need = extendExisting(search, unit, after, need)
    while (need > 0) {
      const best = bestSlot(search, unit, after, need)
      if (!best) break
      reserve(unit, best.range, best.window)
      need -= minutes([best.range])
    }
    const placed = data.get(unit.key)
    if (placed && placed.length && problem.gap === 0 && policy.splittable)
      data.set(unit.key, coalesceSpans(unit, placed, problem.gap))
  }
  return data
}

export function offline(request: PlanRequest): PlanResult {
  const problem = buildProblem(request)
  let data = greedy(problem)
  // Preserve valid sessions unless releasing them improves coverage without
  // sacrificing another unit. The second pass is never applied unvalidated.
  if (
    request.snapshot.preferences.preserveExistingPlans &&
    problem.movable.length &&
    unscheduled(problem, data).length
  ) {
    const trial = greedy(problem, false)
    try {
      validateAllocation(problem, trial)
      const gains = Array.from(problem.units.keys()).map(
        (id) => minutes(trial.get(id) ?? []) - minutes(data.get(id) ?? [])
      )
      if (gains.every((n) => n >= 0) && gains.some((n) => n > 0)) data = trial
    } catch (_) {
      // Discard an illegal alternative and validate the preserved plan below.
    }
  }
  const base = { requestId: request.requestId, baseRevision: request.baseRevision }
  try {
    validateAllocation(problem, data)
    const operations = planChanges(problem, data)
    const pending = unscheduled(problem, data)
    return {
      ...base,
      solverStatus: 'FALLBACK',
      operations,
      unscheduled: pending,
      replanMode: 'DEVICE',
      explanation:
        '依据本机课表和作息调整了 ' + operations.length + ' 个时段，' + pending.length + ' 项尚需安排。',
      warnings: []
    }
  } catch (_) {
    return {
      ...base,
      solverStatus: 'UNKNOWN',
      operations: [],
      unscheduled: unscheduled(problem, new Map()),
      replanMode: 'DEVICE',
      explanation: '当前条件下无法生成可用方案，已保留原安排。',
      warnings: ['请核对锁定时段和前置依赖']
    }
  }
}
