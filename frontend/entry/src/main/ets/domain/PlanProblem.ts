import type { Item, Step, Block, PlanRequest, SessionPolicy } from './Contracts'
import { copy } from './State'
import { ms, MINUTE, live, occupied } from './Time'
import { topo, requireRule, lateLocks } from './Rules'
import type { Span, DayWindows } from './Availability'
import { eligible, freeDays, minutes, remaining, riskScore, span } from './Availability'

export interface Window extends Span {
  day: number
}
export interface Unit {
  key: string
  itemId: string
  stepId: string | null
  policy: SessionPolicy
  total: number
  need: number
  priority: number
  due: number
  mutable: boolean
  lockedConflict: boolean
  windows: Window[]
  kept: Span[]
  old: Block[]
  parents: string[]
}
export interface Problem {
  request: PlanRequest
  units: Map<string, Unit>
  days: DayWindows[]
  movable: Block[]
  start: number
  end: number
  gap: number
}
export type Allocation = Map<string, Span[]>

export function unitKey(item: string, step: string | null): string {
  return step ? 's' + step : 'i' + item
}

export function effectiveMax(policy: SessionPolicy, gap: number): number {
  return policy.splittable && gap === 0 ? 1440 : policy.maxMinutes
}

export function buildProblem(request: PlanRequest): Problem {
  const source = request.snapshot
  const late = lateLocks(source, ms(source.now))
  const activeConflict =
    late.size && source.blocks.some((block) => block.status === 'ACTIVE' && late.has(block.id))
  const schedule = activeConflict ? copy(source) : source
  if (activeConflict) {
    for (const block of schedule.blocks) if (late.has(block.id)) block.status = 'BLOCKED'
  }
  const start = Math.ceil(ms(schedule.now) / MINUTE) * MINUTE,
    end = Math.floor(ms(schedule.horizonEnd) / MINUTE) * MINUTE
  requireRule(request.baseRevision === schedule.revision, '日程已更新')
  requireRule(start < end && end - start <= 43200 * MINUTE, '规划时间范围不正确')
  const ids = new Set(request.affectedItemIds)
  const accepted = (id: string): boolean => !ids.size || ids.has(id)
  const active = new Map(
    schedule.items
      .filter((item) => live(item.status) && !item.pendingTime && ['FLEXIBLE', 'PROJECT'].includes(item.kind))
      .map((item) => [item.id, item])
  )
  const movable = schedule.blocks.filter(
    (b) =>
      accepted(b.itemId) &&
      active.has(b.itemId) &&
      b.status === 'ACTIVE' &&
      b.mobility === 'MOVABLE' &&
      ms(b.startAt) > ms(schedule.now) &&
      ms(b.endAt) <= end
  )
  const omit = new Set(movable.map((b) => b.id))
  const days = freeDays(schedule, start, end, omit)
  const units = new Map<string, Unit>()
  const parentIds = new Set(
    schedule.steps.filter((step) => step.status !== 'CANCELLED').map((step) => step.itemId)
  )
  const steps = new Map(schedule.steps.map((step) => [step.id, step]))
  const order = topo(schedule)
  const successors = new Map<string, Set<string>>()
  for (const id of order.slice().reverse()) {
    const children = new Set<string>()
    for (const e of schedule.dependencies.filter(
      (e) => e.predecessorId === id && live(steps.get(e.successorId)!.status)
    )) {
      children.add(e.successorId)
      for (const next of successors.get(e.successorId) ?? []) children.add(next)
    }
    successors.set(id, children)
  }
  function add(item: Item, step?: Step): void {
    const stepId = step?.id ?? null
    const id = unitKey(item.id, stepId)
    const work = step ?? item
    const budgets: Window[] = []
    days.forEach((day, j) => {
      for (const w of eligible(day.windows, item, step)) budgets.push({ start: w.start, end: w.end, day: j })
    })
    const due = Math.min(
      item.deadlineAt ? ms(item.deadlineAt) : Infinity,
      step?.deadlineAt ? ms(step.deadlineAt) : Infinity
    )
    const kept: Span[] = []
    const old: Block[] = []
    let lockedConflict = false
    for (const b of schedule.blocks) {
      if (b.itemId !== item.id || b.stepId !== stepId || !occupied(b) || ms(b.endAt) <= ms(schedule.now))
        continue
      if (omit.has(b.id)) old.push(b)
      else if (b.status === 'BLOCKED') lockedConflict = true
      else kept.push(span(b))
    }
    const parents = step
      ? schedule.dependencies
          .filter((e) => e.successorId === step.id && steps.get(e.predecessorId)?.status !== 'COMPLETED')
          .map((e) => unitKey(item.id, e.predecessorId))
      : []
    const total = remaining(work)
    const priority = riskScore(
      item,
      start,
      total,
      minutes(budgets),
      step ? (successors.get(step.id)?.size ?? 0) : 0
    )
    units.set(id, {
      key: id,
      itemId: item.id,
      stepId,
      policy: work.sessionPolicy,
      total,
      need: Math.max(0, total - minutes(kept)),
      priority,
      due,
      mutable: accepted(item.id),
      lockedConflict,
      windows: budgets,
      kept,
      old,
      parents
    })
  }
  for (const item of active.values()) if (!parentIds.has(item.id)) add(item)
  for (const id of order) {
    const step = steps.get(id)!
    if (live(step.status) && active.has(step.itemId)) add(active.get(step.itemId)!, step)
  }
  for (const b of movable) requireRule(units.has(unitKey(b.itemId, b.stepId)), '已结束步骤或父任务有多余安排')
  return { request, units, days, movable, start, end, gap: schedule.preferences.breakMinutes }
}

export function readyAt(problem: Problem, unit: Unit, slots: Allocation): number {
  let value = problem.start
  for (const id of unit.parents) {
    const parent = problem.units.get(id)
    const placed = slots.get(id) ?? []
    if (!parent || !parent.total || minutes(placed) < parent.need) return Infinity
    for (const r of parent.kept.concat(placed)) value = Math.max(value, r.end)
  }
  return value
}
