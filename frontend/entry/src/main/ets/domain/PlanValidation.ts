import type {
  Block,
  PlanRequest,
  PlanResult,
  CreateBlock,
  MoveBlock,
  RemoveBlock,
  Unscheduled
} from './Contracts'
import { copy } from './State'
import { MINUTE } from './Time'
import { requireRule } from './Rules'
import type { Span } from './Availability'
import { minutes, span } from './Availability'
import { buildProblem, effectiveMax, readyAt, unitKey } from './PlanProblem'
import type { Allocation, Problem, Unit } from './PlanProblem'

export function validateAllocation(problem: Problem, slots: Allocation, checkParents = true): void {
  const budgets = problem.days.map((d) => d.budget)
  const all: Span[] = []
  for (const [id, booked] of slots) {
    const unit = problem.units.get(id)
    requireRule(unit && unit.mutable, '存在范围外的执行安排')
    const total = minutes(booked)
    requireRule(total <= unit.need, '安排超过剩余用时')
    requireRule(
      unit.policy.splittable ||
        !booked.length ||
        (booked.length === 1 && !unit.kept.length && total === unit.need),
      '这项工作需要一次完成'
    )
    const ordered = booked.slice().sort((a, b) => a.start - b.start)
    for (let j = 0; j < ordered.length; j++) {
      const b = ordered[j]
      const length = (b.end - b.start) / MINUTE
      requireRule(
        b.start >= problem.start &&
          b.end <= problem.end &&
          length > 0 &&
          b.start % MINUTE === 0 &&
          b.end % MINUTE === 0,
        '请使用未来的整分钟时段'
      )
      requireRule(
        length <= effectiveMax(unit.policy, problem.gap) &&
          (length >= unit.policy.minMinutes ||
            (j === ordered.length - 1 && total === unit.need && unit.kept.every((k) => k.end <= b.start))),
        '单次用时不符合要求'
      )
      const w = unit.windows.find((w) => w.start <= b.start && b.end <= w.end)
      requireRule(w, '请避开已有安排、截止时间和休息时段')
      budgets[w.day] -= length
      requireRule(budgets[w.day] >= 0, '已超过每日任务时长上限')
      all.push(b)
    }
  }
  all.sort((a, b) => a.start - b.start)
  for (let i = 1; i < all.length; i++)
    requireRule(all[i - 1].end + problem.gap * MINUTE <= all[i].start, '任务重叠或没有留够休息时间')
  if (checkParents)
    for (const unit of problem.units.values()) {
      if (!unit.mutable || !unit.parents.length) continue
      const after = readyAt(problem, unit, slots)
      for (const r of (slots.get(unit.key) ?? []).concat(unit.kept))
        requireRule(r.start >= after, '前置步骤尚未完整安排')
    }
}

function missingReason(problem: Problem, unit: Unit, slots: Allocation): string {
  if (unit.lockedConflict) return 'LOCK_CONFLICT'
  if (unit.due <= problem.start) return 'DEADLINE_PASSED'
  if (!unit.total) return 'MISSING_DATA'
  if (readyAt(problem, unit, slots) === Infinity) return 'DEPENDENCY'
  const days = new Set(unit.windows.map((window) => window.day))
  let budget = 0
  for (const day of days) budget += problem.days[day].budget
  if (days.size && budget < unit.need) return 'DAILY_LIMIT'
  if (unit.due !== Infinity && unit.due > problem.end) return 'OUTSIDE_HORIZON'
  return 'NO_WINDOW'
}

export function unscheduled(problem: Problem, slots: Allocation): Unscheduled[] {
  const out: Unscheduled[] = []
  for (const unit of problem.units.values()) {
    const left = unit.need - minutes(slots.get(unit.key) ?? [])
    if (!unit.mutable || (left === 0 && unit.total)) continue
    const reason = missingReason(problem, unit, slots)
    out.push({ itemId: unit.itemId, stepId: unit.stepId, remainingMinutes: left, reason })
  }
  return out
}

// Validate the final state, not just changed intervals. Mutations are applied to copies only.
export function validatePlan(request: PlanRequest, result: PlanResult): Block[] {
  requireRule(
    result.requestId === request.requestId && result.baseRevision === request.baseRevision,
    '方案版本已过期'
  )
  requireRule(['OPTIMAL', 'FEASIBLE', 'FALLBACK'].includes(result.solverStatus), '没有可应用的计划')
  const problem = buildProblem(request)
  const current = new Map(problem.movable.map((b) => [b.id, copy(b)]))
  const all = new Set(request.snapshot.blocks.map((b) => b.id))
  const touched = new Set<string>()
  for (const op of result.operations) {
    const id = op.op === 'CREATE_BLOCK' ? (op as CreateBlock).block.id : (op as RemoveBlock).blockId
    requireRule(!touched.has(id) && id.length > 0 && id.length <= 128, '方案含有重复或无效标识')
    touched.add(id)
    if (op.op === 'CREATE_BLOCK') {
      const b = (op as CreateBlock).block
      requireRule(
        !all.has(id) &&
          b.mobility === 'MOVABLE' &&
          b.status === 'ACTIVE' &&
          b.source === 'AI' &&
          b.revision === 1,
        '禁止创建或替换受保护的时段'
      )
      current.set(id, copy(b))
    } else {
      const b = current.get(id)
      requireRule(b && (op as MoveBlock).expectedRevision === b.revision, '时间已更改或不能移动')
      if (op.op === 'REMOVE_BLOCK') b.status = 'INVALIDATED'
      else {
        requireRule(op.op === 'MOVE_BLOCK', '未知排程操作')
        b.startAt = (op as MoveBlock).startAt
        b.endAt = (op as MoveBlock).endAt
      }
    }
  }
  const slots: Allocation = new Map()
  for (const b of current.values()) {
    if (b.status !== 'ACTIVE') continue
    const k = unitKey(b.itemId, b.stepId)
    const unit = problem.units.get(k)
    requireRule(unit && unit.itemId === b.itemId && unit.stepId === b.stepId, '时间块关联对象无效')
    slots.set(k, (slots.get(k) ?? []).concat(span(b)))
  }
  validateAllocation(problem, slots)
  const expected = unscheduled(problem, slots)
  requireRule(
    expected.length === result.unscheduled.length &&
      expected.every((x) =>
        result.unscheduled.some(
          (y) => x.itemId === y.itemId && x.stepId === y.stepId && x.remainingMinutes === y.remainingMinutes
        )
      ),
    '未安排工作量不一致'
  )
  return Array.from(current.values()).filter((b) => touched.has(b.id))
}
