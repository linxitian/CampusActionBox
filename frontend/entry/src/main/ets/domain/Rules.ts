import type { Snapshot, Item, Step, Block, Preferences } from './Contracts'
import { at, dateKey, ms, live, weekday, courseDay, courses, overlaps, occupied, iso, DAY } from './Time'
import type { State } from './State'

export function requireRule(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

function validId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !Object.prototype.hasOwnProperty.call(Object.prototype, id)
}

function unique(values: string[]): void {
  requireRule(values.every(validId) && new Set(values).size === values.length, '对象标识无效或重复')
}

export function topo(s: Snapshot): string[] {
  const entries = new Map(s.steps.map(v => [v.id, v]))
  const count = new Map(s.steps.map(v => [v.id, 0]))
  const links = new Map(s.steps.map(v => [v.id, new Set<string>()]))
  for (const d of s.dependencies) {
    const a = entries.get(d.predecessorId)
    const b = entries.get(d.successorId)
    requireRule(a && b && a.status!=='CANCELLED' && b.status!=='CANCELLED' && a.itemId === b.itemId && a.id !== b.id, '前置步骤缺失或不属于同一目标')
    const chain = links.get(a.id)!
    requireRule(!chain.has(b.id), '前置步骤重复')
    chain.add(b.id)
    count.set(b.id, count.get(b.id)! + 1)
  }
  const ready = Array.from(count.keys()).filter(k => !count.get(k)).sort()
  for (let i = 0; i < ready.length; i++) {
    for (const next of links.get(ready[i])!) {
      const left = count.get(next)! - 1
      count.set(next, left)
      if (left === 0) ready.push(next)
    }
  }
  requireRule(ready.length === s.steps.length, '步骤存在循环依赖')
  return ready
}

export function readyToStart(s: Snapshot, stepId: string): boolean {
  return s.dependencies.filter(e => e.successorId === stepId)
    .every(e => s.steps.some(x => x.id === e.predecessorId && x.status === 'COMPLETED'))
}

export function assertPreferences(p: Preferences): void {
  requireRule(p.maxDailyTaskMinutes > 0 && p.maxDailyTaskMinutes <= 1440 && p.breakMinutes >= 0 &&
    p.breakMinutes <= 1440 && (p.bufferMinutes ?? 0) >= 0 && (p.bufferMinutes ?? 0) <= 180 &&
    p.minSessionMinutes > 0 && p.minSessionMinutes <= p.preferredSessionMinutes &&
    p.preferredSessionMinutes <= (p.maxSessionMinutes ?? 1440) &&
    (p.maxSessionMinutes ?? 1440) <= 1440, '请核对每日上限、单次时长和休息间隔')
  for (const r of p.rules) {
    requireRule((r.weekday === null) !== (r.localDate === null) &&
      (r.weekday === null || (r.weekday >= 1 && r.weekday <= 7)) &&
      r.startMinute >= 0 && r.startMinute < r.endMinute && r.endMinute <= 1440 &&
      ['AVAILABLE','PROTECTED','PREFERRED'].includes(r.kind), '请核对作息时间范围')
    if (r.localDate) at(r.localDate, 0, p.timezone)
  }
}

function checkWork(i: Item | Step): void {
  const p = i.sessionPolicy
  requireRule(i.title.trim() && i.title.length <= 256 && i.description.length <= 10000, '请填写有效的名称和说明')
  requireRule(p.minMinutes > 0 && p.minMinutes <= p.preferredMinutes &&
    p.preferredMinutes <= p.maxMinutes && p.maxMinutes <= 1440, '请检查最短、理想和最长时长')
  requireRule(i.estimatedMinutes === null || (Number.isInteger(i.estimatedMinutes) && i.estimatedMinutes >= 0),
    '估计用时不正确')
  requireRule(i.remainingMinutes === null || (Number.isInteger(i.remainingMinutes) && i.remainingMinutes >= 0),
    '剩余时间不正确')
  if (i.deadlineAt !== null) requireRule(Number.isFinite(ms(i.deadlineAt)), '截止时间无效')
  if (i.earliestStartAt) requireRule(Number.isFinite(ms(i.earliestStartAt)), '最早开始时间无效')
  for (const w of i.executionWindows ?? []) requireRule(ms(w.endAt) > ms(w.startAt), '请核对可执行时间范围')
}

// Drop only overrides whose original occurrence no longer exists on this rule.
// The original rows remain in the transaction delta for a later undo.
export function pruneCourseExceptions(s:Snapshot,changed:Set<string>):void {
  s.courseExceptions=s.courseExceptions.filter(e=>{
    if(!changed.has(e.ruleId))return true
    const rule=s.courseRules.find(r=>r.id===e.ruleId)
    const term=s.semesters.find(t=>t.id===rule?.semesterId)
    return !!rule && !!term && rule.weeks.some(w=>courseDay(rule,term,w)===e.originalLocalDate)
  })
}

export function assertDomain(s: Snapshot): void {
  unique(s.items.map(i => i.id))
  unique(s.steps.map(i => i.id))
  unique(s.blocks.map(b => b.id))
  const calendars=[...s.semesters,...(s.pendingCalendars ?? [])]
  unique(calendars.map(v=>v.id))
  unique(s.courseRules.map(v=>v.id).concat(s.items.flatMap(i=>(i.pendingCourses ?? []).map(r=>r.id))))
  unique(s.courseExceptions.map(v => v.id))
  assertPreferences(s.preferences)
  const items = new Map(s.items.map(i => [i.id, i]))
  const steps = new Map(s.steps.map(i => [i.id, i]))
  for (const t of calendars) {
    requireRule(t.name.trim() && (!t.week1Monday || weekday(t.week1Monday) === 1) &&
      (t.weekCount === null || t.weekCount >= 1 && t.weekCount <= 53),
      '请填写学期名称、第一周的周一和总周数')
    if(t.week1Monday) at(t.week1Monday, 0, t.timezone)
    else dateKey(ms(s.now),t.timezone)
    let n = 0, end = 0
    for (const p of t.periods.slice().sort((a,b) => a.periodNo - b.periodNo)) {
      requireRule(p.periodNo > n && p.startMinute >= end && p.startMinute < p.endMinute && p.endMinute <= 1440,
        '节次重复、交叉或时间不正确')
      n = p.periodNo
      end = p.endMinute
    }
  }
  for (const i of s.items) {
    checkWork(i)
    requireRule(!i.relatedCourseId || items.get(i.relatedCourseId)?.kind === 'COURSE', '关联课程不存在')
    requireRule(i.kind !== 'COURSE' || !['ARCHIVED','COMPLETED'].includes(i.status), '课程无须完成')
    requireRule(['COURSE','FIXED','FLEXIBLE','PROJECT'].includes(i.kind), '事项数据不完整')
    requireRule(i.priority >= 0 && i.priority <= 100 && (i.importance ?? 50) >= 0 &&
      (i.importance ?? 50) <= 100, '重要程度应在 0 到 100 之间')
    if (i.pendingTime) {
      requireRule(i.kind!=='COURSE' && !s.blocks.some(b=>b.itemId===i.id && occupied(b)),'请核对日程，只有完整的时间区间才能占用时段')
      if(i.pendingTime.localDate) at(i.pendingTime.localDate,0,s.preferences.timezone)
    }
    if (i.kind === 'FIXED' && live(i.status)) {
      requireRule(s.blocks.filter(b=>b.itemId===i.id && occupied(b)).length===(i.pendingTime?0:1),
        '请核对固定日程的时间点或起止时间')
    }
    for(const r of i.pendingCourses ?? []) {
      requireRule(i.kind==='COURSE' && (!r.semesterId || calendars.some(t=>t.id===r.semesterId)) &&
        (!r.endPeriod || !r.startPeriod || r.startPeriod<=r.endPeriod) &&
        r.weeks.every(w=>Number.isInteger(w) && w>=1 && w<=53) && new Set(r.weeks).size===r.weeks.length,
        '请核对待补的课程、周次和节次')
    }
    if (i.kind === 'COURSE' && live(i.status)) requireRule(i.pendingCourses?.length ||
      s.courseRules.some(r=>r.itemId===i.id),'课程缺少可编辑的课次')
  }
  for (const step of s.steps) {
    checkWork(step)
    const parent = items.get(step.itemId)
    requireRule(parent && ['FLEXIBLE','PROJECT'].includes(parent.kind) && step.estimatedMinutes > 0, '请检查步骤所属目标与用时')
  }
  topo(s)
  for (const r of s.courseRules) {
    const t = s.semesters.find(t => t.id === r.semesterId)
    requireRule(t && items.get(r.itemId)?.kind === 'COURSE', '课程与学期不匹配')
    requireRule(r.startPeriod <= r.endPeriod && t.periods.some(p => p.periodNo === r.startPeriod) &&
      t.periods.some(p => p.periodNo === r.endPeriod), '请先在学期设置中补充实际节次')
    requireRule(r.weekday >= 1 && r.weekday <= 7 && r.weeks.length && new Set(r.weeks).size === r.weeks.length &&
      r.weeks.every(w => Number.isInteger(w) && w >= 1 && w <= t.weekCount), '教学周超出学期或存在重复')
  }
  const seen = new Set<string>()
  for (const e of s.courseExceptions) {
    const rule = s.courseRules.find(r => r.id === e.ruleId)
    const term = s.semesters.find(t => t.id === rule?.semesterId)
    const key = e.ruleId + ':' + e.originalLocalDate
    requireRule(!seen.has(key) && rule && term && rule.weeks.some(w => courseDay(rule, term, w) === e.originalLocalDate),
      '调停课未对应到有效课次')
    seen.add(key)
    requireRule(e.action === 'CANCEL' ? !e.startAt && !e.endAt :
      e.action === 'MOVE' && e.startAt && e.endAt && ms(e.startAt) < ms(e.endAt), '调课时间不正确')
  }
  for (const b of s.blocks) {
    const i = items.get(b.itemId)
    requireRule(i && i.kind !== 'COURSE' && b.source !== 'COURSE' && ms(b.startAt) < ms(b.endAt), '执行时段或关联事项无效')
    if (b.stepId !== null) requireRule(steps.get(b.stepId)?.itemId === b.itemId, '时段未对应到有效步骤')
    if (!occupied(b)) continue
    requireRule(live(i.status) && (!b.stepId || live(steps.get(b.stepId)!.status)), '已结束事项不能继续占用时间')
    requireRule((i.kind === 'FIXED') === (b.mobility === 'IMMUTABLE'), '时间保护规则不匹配')
    requireRule(b.status !== 'BLOCKED' || b.mobility === 'LOCKED', '仅保留需要处理的锁定时段')
  }
}

// The owner and its step both impose a hard deadline. A stale snapshot may still
// describe the lock as active, so planning and persistence use the same check.
export function lateLocks(s: Snapshot, now: number): Set<string> {
  const locks = s.blocks.filter(b => b.mobility === 'LOCKED' && occupied(b) && ms(b.endAt) > now)
  const invalid = new Set<string>()
  if (!locks.length) return invalid
  const items = new Map(s.items.map(item => [item.id, item.deadlineAt]))
  const steps = new Map(s.steps.map(step => [step.id, step.deadlineAt]))
  for (const block of locks) {
    const due = items.get(block.itemId)
    const stepDue = block.stepId ? steps.get(block.stepId) : null
    const end = ms(block.endAt)
    if ((due && end > ms(due)) || (stepDue && end > ms(stepDue))) invalid.add(block.id)
  }
  return invalid
}

// A relaxed deadline may rehabilitate a previously blocked lock. Recheck collisions
// in the proposal before calculating any new work, without invalidating movable blocks.
export function restoreDeadlineLocks(before: Snapshot, after: Snapshot, now: number): void {
  if (!before.blocks.some(block => block.status === 'BLOCKED')) return
  const previous = lateLocks(before, now)
  if (!previous.size) return
  const locks = after.blocks.filter(block => block.mobility === 'LOCKED' && occupied(block) && ms(block.endAt) > now)
  const end = locks.reduce((last, block) => Math.max(last, ms(block.endAt)), now + DAY)
  const busy = fixedOccupancy(after, now, end).concat(locks)
  reconcileLocks(after, locks.filter(block => previous.has(block.id)), busy, now)
}

function fixedOccupancy(schedule: Snapshot, now: number, end: number): Block[] {
  return schedule.blocks.filter(block => block.mobility === 'IMMUTABLE' && occupied(block))
    .concat(courses(schedule, now, end))
}

function reconcileLocks(schedule: Snapshot, locks: Block[], busy: Block[], now: number): Set<string> {
  const affected = new Set<string>()
  const late = lateLocks(schedule, now)
  for (const block of locks) {
    const conflict = late.has(block.id) || busy.some(other => other !== block &&
      overlaps(ms(other.startAt), ms(other.endAt), Math.max(now, ms(block.startAt)), ms(block.endAt)))
    const status = conflict ? 'BLOCKED' : 'ACTIVE'
    if (status !== block.status) {
      block.status = status
      affected.add(block.itemId)
    }
  }
  return affected
}

// Preserve history and immutable appointments. A blocked lock still consumes space.
export function protectCalendar(state: State, now: number): string[] {
  const s = state.schedule
  const candidates = s.blocks.filter(b => b.mobility !== 'IMMUTABLE' && occupied(b) && ms(b.endAt) > now)
  if (!candidates.length) return []
  const last = candidates.reduce((v, b) => Math.max(v, ms(b.endAt)), now + DAY)
  const locks = candidates.filter(b => b.mobility === 'LOCKED')
  const busy = fixedOccupancy(s, now, last).concat(locks)
  const affected = reconcileLocks(s, locks, busy, now)
  for (const b of candidates.filter(b => b.mobility === 'MOVABLE')) {
    if (!busy.some(x => overlaps(ms(x.startAt), ms(x.endAt), Math.max(now,ms(b.startAt)), ms(b.endAt)))) continue
    if (ms(b.startAt) < now) {
      b.endAt = iso(now)
      b.status = 'INVALIDATED'
    } else b.status = 'INVALIDATED'
    affected.add(b.itemId)
  }
  return Array.from(affected)
}
