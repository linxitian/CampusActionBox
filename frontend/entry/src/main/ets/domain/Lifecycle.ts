import type { Block, Item, Step } from './Contracts'
import type { State, Action, Completion } from './State'
import { readyToStart, requireRule } from './Rules'
import { iso, live, ms, occupied } from './Time'

export function findItem(state: State, id: string): Item {
  const item = state.schedule.items.find(i => i.id === id)
  requireRule(item, '内容已移除，请返回列表')
  return item
}

export function endSlots(blocks: Block[], itemId: string, stepId: string | null, now: number, finished: boolean): void {
  for (const b of blocks) {
    if (b.itemId !== itemId || (stepId && b.stepId !== stepId) || !occupied(b)) continue
    if (ms(b.startAt) < now) {
      if (ms(b.endAt) > now && (finished || b.mobility!=='IMMUTABLE')) b.endAt = iso(now)
      b.status = finished ? 'COMPLETED' : 'CANCELLED'
    } else b.status = 'CANCELLED'
  }
}

function record(state: State, itemId: string, stepId: string | null, action: Action, actual: number | null): void {
  const id = action.id + (stepId ? ':step' : ':item')
  const fixed=stepId?undefined:state.schedule.blocks.find(b=>b.itemId===itemId && b.mobility==='IMMUTABLE' && occupied(b))
  state.completions.push({ id, itemId, stepId, operationId:id, completedAt:action.at, revokedAt:null, actualMinutes:actual,
    originalEndAt:fixed ? ms(fixed.endAt) : null })
  endSlots(state.schedule.blocks, itemId, stepId, action.at, true)
}

export function updateProgress(state: State, item: Item): void {
  const steps = state.schedule.steps.filter(s => s.itemId === item.id && s.status !== 'CANCELLED')
  if (!steps.length) return
  item.estimatedMinutes = steps.reduce((n, s) => n + s.estimatedMinutes, 0)
  item.remainingMinutes = steps.filter(s => live(s.status)).reduce((n, s) => n + s.remainingMinutes, 0)
  if (live(item.status)) item.status = steps.some(s => s.status === 'COMPLETED') ? 'IN_PROGRESS' : 'PENDING'
}

export function finish(state: State, action: Action, itemId: string, stepId: string | null,
  confirmed: boolean = false, actual: number | null = null): void {
  const item = findItem(state, itemId)
  requireRule(item.kind !== 'COURSE', '课程不计完成次数')
  if (item.status === 'COMPLETED') return
  requireRule(live(item.status), '事项已经取消或归档')
  const steps = state.schedule.steps.filter(s => s.itemId === itemId && s.status !== 'CANCELLED')
  if (stepId) {
    const step = steps.find(s => s.id === stepId)
    requireRule(step, '步骤已移除')
    if (step.status === 'COMPLETED') return
    requireRule(readyToStart(state.schedule, stepId), '请先完成前置步骤')
    delete state.missed[itemId]
    step.status = 'COMPLETED'
    record(state, itemId, stepId, action, actual)
    updateProgress(state, item)
    if (steps.some(s => live(s.status))) return
  } else if (steps.some(s => live(s.status))) {
    requireRule(confirmed, '仍有未完成的步骤，请确认是否直接结束整个目标')
  }
  delete state.missed[itemId]
  item.status = 'COMPLETED'
  record(state, itemId, null, action, stepId ? null : actual)
}

export function activeEvent(state: State, itemId: string, stepId: string | null): Completion | undefined {
  return state.completions.find(e => e.itemId === itemId && e.stepId === stepId && e.revokedAt === null)
}

// An interval removed by editing a time point belongs to history.
// Only the latest cancelled or completed appointment can be restored.
function lastAppointment(state: State, itemId: string): Block | undefined {
  const blocks = state.schedule.blocks
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (block.itemId === itemId && block.mobility === 'IMMUTABLE' && block.status !== 'INVALIDATED') {
      return block
    }
  }
  return undefined
}

export function reopen(state: State, action: Action, itemId: string, stepId: string | null, fixed?: Block): void {
  const item = findItem(state, itemId)
  const event = activeEvent(state, itemId, stepId)
  if (!event) return
  event.revokedAt = action.at
  const parent = activeEvent(state, itemId, null)
  if (parent) parent.revokedAt = action.at
  const steps = state.schedule.steps.filter(s => s.itemId === itemId && s.status !== 'CANCELLED')
  if (stepId) {
    const step = steps.find(s => s.id === stepId)
    requireRule(step, '步骤已移除')
    step.status = 'PENDING'
    if (state.schedule.dependencies.some(d => d.predecessorId === stepId &&
      steps.some(s => s.id === d.successorId && s.status === 'COMPLETED'))) {
      state.messages.push('已保留后续步骤的完成记录，请核对前置进度')
    }
  } else if (steps.length && steps.every(s => s.status === 'COMPLETED')) {
    // Reopen the step that completed the parent. Never manufacture an extra pending step.
    const last = state.completions.filter(e => e.itemId === itemId && e.stepId && e.revokedAt === null)
      .sort((a,b) => b.completedAt - a.completedAt)[0]
    if (last) {
      last.revokedAt = action.at
      const step = steps.find(s => s.id === last.stepId)
      if (step) step.status = 'PENDING'
    }
  }
  delete state.deleted[itemId]
  delete state.missed[itemId]
  item.status = 'PENDING'
  updateProgress(state,item)
  if (item.kind === 'FIXED' && !item.pendingTime) {
    const block = state.schedule.blocks.find(b => b.itemId === itemId && b.id === fixed?.id) ??
      lastAppointment(state, itemId)
    requireRule(block, '无法找到此前的时间，请手动修改')
    if (fixed && fixed.id === block.id && block.status !== 'ACTIVE') {
      block.startAt = fixed.startAt
      block.endAt = fixed.endAt
    } else if (event.originalEndAt && event.originalEndAt>ms(block.startAt)) block.endAt=iso(event.originalEndAt)
    block.status = 'ACTIVE'
  }
}

export function cancel(state: State, itemId: string, now: number, remove = false): void {
  const item = findItem(state, itemId)
  if (item.status !== 'COMPLETED') item.status = 'CANCELLED'
  else item.status = 'ARCHIVED'
  delete state.missed[itemId]
  if (remove) state.deleted[itemId] = now
  endSlots(state.schedule.blocks, itemId, null, now, false)
}

export function cancelMany(state: State, ids: string[], now: number, remove = false): number {
  let count = 0
  for (const id of new Set(ids)) {
    const item = state.schedule.items.find(i => i.id === id)
    if (!item || (remove && state.deleted[id]) || (!remove && !live(item.status))) continue
    cancel(state, id, now, remove)
    count++
  }
  requireRule(count > 0, '所选内容已移除')
  return count
}

export function restoreCancelled(state:State,itemId:string):void {
  const item=findItem(state,itemId)
  requireRule(item.status==='CANCELLED' && !state.deleted[itemId],'仅可恢复已取消的事项')
  if (item.kind==='FIXED' && !item.pendingTime) {
    const fixed = lastAppointment(state, itemId)
    requireRule(fixed,'原时间已不存在')
    fixed.status='ACTIVE'
  }
  item.status='PENDING'
  updateProgress(state,item)
}

export function setActual(state:State,id:string,minutes:number|null):void {
  const event=state.completions.find(e=>e.id===id && e.revokedAt===null)
  requireRule(event,'该条记录已变化')
  requireRule(minutes===null || (Number.isInteger(minutes) && minutes>0 && minutes<=525600),'请填写有效的用时分钟数')
  // A parent total and the sum of its step times cannot both describe the same effort.
  if (minutes!==null) requireRule(!state.completions.some(e=>e.itemId===event.itemId && e.revokedAt===null &&
    e.actualMinutes!==null && !!event.stepId!==!!e.stepId),'请先清空另一种口径的用时，再记录总用时或分步用时')
  event.actualMinutes=minutes
}

// This explicit operation concerns a finished parent and its steps together. Archiving
// elsewhere always preserves completion statistics and the ability to reopen the task.
export function eraseHistory(state:State,itemId:string,now:number):void {
  const item=findItem(state,itemId)
  requireRule(activeEvent(state,itemId,null) && ['COMPLETED','ARCHIVED'].includes(item.status),'仅可删除已完成事项的记录')
  item.status='ARCHIVED'
  state.deleted[item.id]=now
  const removed=new Set(state.schedule.steps.filter(x=>x.itemId===itemId).map(x=>x.id))
  for (const x of state.schedule.steps.filter(x=>x.itemId===itemId)) x.status='CANCELLED'
  state.schedule.dependencies=state.schedule.dependencies.filter(e=>!removed.has(e.predecessorId) && !removed.has(e.successorId))
  for (const b of state.schedule.blocks.filter(b=>b.itemId===itemId)) b.status='CANCELLED'
  state.completions=state.completions.filter(e=>e.itemId!==itemId)
}

export function expire(state: State, now: number): string[] {
  const ids = new Set<string>()
  for (const b of state.schedule.blocks) {
    if (b.mobility === 'IMMUTABLE' || !occupied(b) || ms(b.endAt) > now) continue
    b.status = 'INVALIDATED'
    ids.add(b.itemId)
  }
  // A single resumption can discover several expired segments. Count that as one
  // review opportunity. After one automatic retry, wait for actual progress.
  for (const id of ids) state.missed[id]=Math.min(2,(state.missed[id] ?? 0)+1)
  if (ids.size) state.messages.push('有执行时段已结束，请核对剩余用时')
  return Array.from(ids)
}

export function removeStep(state: State, step: Step, now: number): void {
  requireRule(step.status !== 'COMPLETED', '请先恢复该步骤，再移除')
  step.status = 'CANCELLED'
  endSlots(state.schedule.blocks, step.itemId, step.id, now, false)
  state.schedule.dependencies = state.schedule.dependencies.filter(d =>
    d.predecessorId !== step.id && d.successorId !== step.id)
  updateProgress(state, findItem(state, step.itemId))
}
