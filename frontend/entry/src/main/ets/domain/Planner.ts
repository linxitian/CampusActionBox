import type { Snapshot, Block, PlanRequest, PlanResult } from './Contracts'
import { copy, snapshot } from './State'
import type { Action, State } from './State'
import { iso, ms, MINUTE, live, at, dateKey } from './Time'
import { requireRule, lateLocks } from './Rules'
import { equal } from './Changes'
import { eligible, freeDays, minutes, remaining, span } from './Availability'
import type { Allocation } from './PlanProblem'
import { buildProblem, effectiveMax, readyAt, unitKey } from './PlanProblem'
import { validateAllocation, validatePlan } from './PlanValidation'
import { greedy } from './LocalPlanner'

export { validatePlan } from './PlanValidation'
export { offline } from './LocalPlanner'

// Reconnecting is not a reason to reshuffle a legal local plan. Compare the
// actual incumbent in this same horizon/scope, not an unrelated lastPlan.
export function improvesExisting(request: PlanRequest, result: PlanResult): boolean {
  const problem = buildProblem(request)
  const prior: Allocation = new Map()
  const current = new Map(problem.movable.map((b) => [b.id, b]))
  for (const unit of problem.units.values())
    if (unit.mutable && unit.old.length) prior.set(unit.key, unit.old.map(span))
  try {
    validateAllocation(problem, prior)
  } catch (_) {
    return true
  }
  for (const b of validatePlan(request, result)) {
    if (b.status === 'ACTIVE') current.set(b.id, b)
    else current.delete(b.id)
  }
  const next: Allocation = new Map()
  for (const b of current.values()) {
    const id = unitKey(b.itemId, b.stepId)
    next.set(id, (next.get(id) ?? []).concat(span(b)))
  }
  let more = false
  for (const unit of problem.units.values()) {
    const old = minutes(prior.get(unit.key) ?? [])
    const value = minutes(next.get(unit.key) ?? [])
    if (value < old) return false
    if (value > old) more = true
  }
  if (more) return true
  if (request.snapshot.preferences.preserveExistingPlans) return false
  const zone = request.snapshot.preferences.timezone
  function quality(data: Allocation): number {
    let score = 0
    for (const ranges of data.values())
      for (const r of ranges) {
        const d = problem.days.find((day) => day.date === dateKey(r.start, zone))
        const pref =
          d?.preferred
            .filter((q) => at(d.date, q.startMinute, zone) <= r.start && at(d.date, q.endMinute, zone) >= r.end)
            .reduce((best, q) => Math.max(best, q.weight), 0) ?? 0
        score += pref - 150
      }
    return score
  }
  return quality(next) > quality(prior)
}

export function applyPlan(state: State, request: PlanRequest, result: PlanResult, now: number): void {
  requireRule(state.schedule.revision === request.baseRevision, '当前日程已变化')
  const current = copy(request)
  current.snapshot.now = iso(Math.max(ms(request.snapshot.now), now))
  const updates = validatePlan(current, result)
  for (const b of updates) {
    const index = state.schedule.blocks.findIndex((v) => v.id === b.id)
    if (index >= 0) {
      const prev = request.snapshot.blocks.find((v) => v.id === b.id)
      requireRule(
        prev && prev.revision === state.schedule.blocks[index].revision && prev.mobility === 'MOVABLE',
        '执行时段已更改'
      )
      state.schedule.blocks[index] = b
    } else state.schedule.blocks.push(b)
  }
  state.lastPlan = copy(result)
}

// A lock changes mobility, never the legality of the user's chosen time. Check it
// before it becomes an exclusion in the planner, including dates beyond 30 days.
export function checkManualSlot(s: Snapshot, block: Block, now: number): void {
  const item = s.items.find((i) => i.id === block.itemId)
  const step = s.steps.find((v) => v.id === block.stepId)
  requireRule(item && live(item.status) && item.kind !== 'FIXED' && item.kind !== 'COURSE', '请核对事项状态')
  requireRule(!block.stepId || (step && live(step.status) && step.itemId === item.id), '所属步骤已变化')
  requireRule(
    step || !s.steps.some((v) => v.itemId === item.id && v.status !== 'CANCELLED'),
    '请选择要执行的步骤'
  )
  const start = ms(block.startAt),
    end = ms(block.endAt)
  const day = dateKey(start, s.preferences.timezone)
  requireRule(
    start >= now && start < end && start % MINUTE === 0 && end % MINUTE === 0,
    '请使用未来的整分钟时段'
  )
  requireRule(day === dateKey(end - 1, s.preferences.timezone), '任务时段不能跨越午夜，请分开安排')
  const first = Math.max(now, at(day, 0, s.preferences.timezone)),
    last = at(day, 1440, s.preferences.timezone)
  const d = freeDays(s, first, last, new Set([block.id]))[0]
  const length = (end - start) / MINUTE
  requireRule(
    d && eligible(d.windows, item, step).some((w) => w.start <= start && w.end >= end),
    '请避开已有安排、截止时间和休息时段'
  )
  requireRule(d.budget >= length, '已超过每日任务时长上限')
  const valid = s.blocks.filter((b) => b.itemId === item.id && b.status === 'ACTIVE' && ms(b.endAt) > now)
  const siblings = valid.filter((b) => b.stepId === block.stepId)
  const total = (blocks: Block[]): number =>
    blocks.reduce((n, b) => n + Math.ceil((ms(b.endAt) - ms(b.startAt)) / MINUTE), 0)
  const amount = total(siblings)
  const limit = remaining(step ?? item)
  requireRule(amount <= limit, '安排超过剩余用时')
  const pol = (step ?? item).sessionPolicy
  requireRule(pol.splittable || (siblings.length === 1 && amount === limit), '这项工作需要一次完成')
  requireRule(
    length <= effectiveMax(pol, s.preferences.breakMinutes) &&
      (length >= pol.minMinutes || (amount === limit && siblings.every((b) => ms(b.endAt) <= end))),
    '单次用时不符合要求'
  )
  if (step)
    for (const edge of s.dependencies) {
      if (edge.successorId === step.id) {
        const pred = s.steps.find((x) => x.id === edge.predecessorId)
        const plan = valid.filter((b) => b.stepId === pred?.id)
        requireRule(
          pred &&
            (pred.status === 'COMPLETED' ||
              (total(plan) >= remaining(pred) && plan.every((b) => ms(b.endAt) <= start))),
          '请先完整安排前置步骤'
        )
      }
      if (edge.predecessorId === step.id) {
        requireRule(
          !valid.some(
            (b) =>
              b.stepId === edge.successorId &&
              b.mobility === 'LOCKED' &&
              (ms(b.startAt) < end || amount < limit)
          ),
          '调整会影响已锁定的后续步骤'
        )
      }
    }
}

// A broken chain must not invalidate every later replan. Probe the remaining
// gaps before a lock, retaining its time and identity even when it is blocked.
export function brokenLocks(state: State, now: number): string[] {
  const s = state.schedule
  const late = lateLocks(s, now)
  const lateIds = s.blocks.filter((b) => b.status === 'ACTIVE' && late.has(b.id)).map((b) => b.id)
  if (!s.dependencies.length) return lateIds
  const locks = s.blocks.filter(
    (b) =>
      b.stepId &&
      b.status === 'ACTIVE' &&
      !late.has(b.id) &&
      b.mobility === 'LOCKED' &&
      ms(b.endAt) > now &&
      ms(b.startAt) <= now + 30 * 1440 * MINUTE
  )
  if (!locks.length) return lateIds
  const affected = Array.from(new Set(locks.map((b) => b.itemId)))
  const current = snapshot(state, now, 30)
  const problem = buildProblem({
    snapshot: current,
    requestId: 'lock-check',
    baseRevision: s.revision,
    reason: 'ITEM_CHANGED',
    affectedItemIds: affected
  })
  const old: Allocation = new Map()
  for (const unit of problem.units.values()) old.set(unit.key, unit.old.map(span))
  function conflicts(data: Allocation): string[] {
    const invalid = new Set<string>()
    const ids: string[] = []
    for (const unit of problem.units.values()) {
      if (!unit.mutable || !unit.parents.length) continue
      const after = unit.parents.some((id) => invalid.has(id)) ? Infinity : readyAt(problem, unit, data)
      if (after === Infinity || unit.kept.concat(data.get(unit.key) ?? []).some((r) => r.start < after)) {
        invalid.add(unit.key)
        for (const b of locks) if (b.stepId === unit.stepId && ms(b.startAt) < after) ids.push(b.id)
      }
    }
    return ids
  }
  if (!conflicts(old).length) return lateIds
  const blocked = conflicts(greedy(problem))
  if (!blocked.length || !s.preferences.preserveExistingPlans) return lateIds.concat(blocked)
  const expanded = conflicts(greedy(problem, false))
  return lateIds.concat(expanded.length < blocked.length ? expanded : blocked)
}

export function repairAfterCommand(before: State, state: State, action: Action): void {
  if (action.plan) return
  const s = snapshot(state, action.at, 30)
  if (!s.blocks.some((b) => b.mobility === 'MOVABLE')) return
  const problem = buildProblem({
    snapshot: s,
    reason: 'ITEM_CHANGED',
    baseRevision: s.revision,
    requestId: action.id,
    affectedItemIds: []
  })
  const keep: Allocation = new Map()
  const current = new Map(state.schedule.blocks.map((b) => [b.id, b]))
  const prior = new Map(before.schedule.blocks.map((b) => [b.id, b]))
  for (const unit of problem.units.values()) {
    if (!unit.old.length) continue
    const ranges = unit.old.map(span)
    keep.set(unit.key, ranges)
    try {
      validateAllocation(problem, keep, false)
      requireRule(
        ranges.every((r) => r.start >= readyAt(problem, unit, keep)),
        '请先安排前置步骤'
      )
    } catch (e) {
      keep.delete(unit.key)
      for (const b of unit.old) {
        if ((action.type === 'MOVE' || action.type === 'PLACE') && !equal(prior.get(b.id), b)) throw e
        current.get(b.id)!.status = 'INVALIDATED'
      }
      action.affected = Array.from(new Set((action.affected ?? []).concat(unit.itemId)))
    }
  }
}
