import type { ChatTurn, Snapshot, DailyUsage, Preferences, AvailabilityRule, Item, SessionPolicy, PlanResult, Draft, Block } from './Contracts'
import type { DiffRow } from './Draft'
import { iso, deviceZone, DAY, MINUTE, dateKey, ms, live } from './Time'

export interface Completion {
  id: string
  operationId: string
  itemId: string
  stepId: string | null
  completedAt: number
  revokedAt: number | null
  actualMinutes: number | null
  originalEndAt?: number | null
}

export interface Source {
  id: string
  hash: string
  kind: string
  text: string
  images: string[]
  referenceAt: number | null
  time: number
}

export interface Reminder {
  historical?:boolean
  id: string
  key: string
  itemId: string
  blockId: string | null
  occurrence: string | null
  purpose: string
  at: number
  desired: string
  actual: string
  systemId: number | null
  revision: number
  readAt: number | null
  title: string
  message: string
}

export interface Options {
  disabledRules?: AvailabilityRule[]
  hiddenPending?: string[]
  setupFinished?: boolean
  readIds?: string[]
  nickname: string
  avatar: string
  theme: string
  reducedMotion: boolean
  view: string
  weekStart: number
  fixedLead: number
  taskLead: number
  dueLead: number
  courseLead: number
  overdue: boolean
  notifyChanges: boolean
  keepImages: boolean
  termId: string
}

export interface ChatThread {
  key:string
  turns:ChatTurn[]
}

export interface State {
  schedule: Snapshot
  threads?:ChatThread[]
  completions: Completion[]
  sources: Source[]
  sourceIds: Record<string, string>
  deleted: Record<string, number>
  options: Options
  reminders: Reminder[]
  lastPlan: PlanResult | null
  messages: string[]
  missed: Record<string,number>
}

export interface LastInput {
  text:string
  images:string[]
  referenceAt:number|null
  hash:string
}

export interface RetainedStep {
  stepId:string
  startAt:string
}

export interface DraftRecord {
  previewRows?:DiffRow[]
  retainedSteps?:RetainedStep[]
  referenceText?:string
  pendingInstruction?:string
  manualPlan?:boolean
  supplement?:boolean
  keepSourceImage?:boolean
  repeatedSource?:boolean
  lastInput?:LastInput
  id: string
  text: string
  images: string[]
  referenceAt: number | null
  hash: string
  draft: Draft | null
  previous: Draft | null
  version: number
  status: string
  createdAt: number
  updatedAt: number
}

export interface Action {
  id: string
  type: string
  actor: string
  at: number
  base: number
  reason: string
  description: string
  target: string
  draftId?: string
  draftVersion?: number
  approvedDraft?: DraftRecord
  undoId?: string
  affected?: string[]
  skipReplan?: boolean
  plan?: PlanResult
}

export interface Change {
  id: string
  type: string
  actor: string
  at: number
  revision: number
  before: string
  after: string
  undoneBy: string | null
}

export interface Work {
  localApplied?:boolean
  id: string
  type: string
  revision: number
  reason: string
  affected: string[]
  retry: number
  lease: number
}

export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function preferences(timezone: string): Preferences {
  const rules: AvailabilityRule[] = []
  for (let d = 1; d <= 7; d++) {
    rules.push({ weekday:d, localDate:null, startMinute:540, endMinute:1260, kind:'AVAILABLE', weight:100, reason:'学习时间' })
    rules.push({ weekday:d, localDate:null, startMinute:720, endMinute:810, kind:'PROTECTED', weight:100, reason:'午餐与午休' })
    rules.push({ weekday:d, localDate:null, startMinute:1080, endMinute:1140, kind:'PROTECTED', weight:100, reason:'晚餐' })
  }
  return { timezone, rules, maxDailyTaskMinutes:360, breakMinutes:10, bufferMinutes:0,
    minSessionMinutes:25, preferredSessionMinutes:60, maxSessionMinutes:120,
    preserveExistingPlans:true, defaultSplittable:true }
}

export function emptyState(now: number = Date.now(), zone: string = deviceZone()): State {
  return {
    schedule: { revision:0, now:iso(now), horizonEnd:iso(now + 7 * DAY), preferences:preferences(zone),
      items:[], steps:[], blocks:[], dependencies:[], semesters:[], courseRules:[], courseExceptions:[] },
    sources:[], sourceIds:{}, deleted:{}, completions:[], reminders:[], lastPlan:null, messages:[], missed:{},
    options:{ nickname:'我的校园', avatar:'', theme:'system', reducedMotion:false, view:'week', weekStart:1,
      fixedLead:60, taskLead:10, dueLead:60, courseLead:10, overdue:true, notifyChanges:true, keepImages:false, termId:'' }
  }
}

export function policy(p: Preferences): SessionPolicy {
  return { minMinutes:p.minSessionMinutes, preferredMinutes:p.preferredSessionMinutes,
    maxMinutes:p.maxSessionMinutes ?? 120, splittable:p.defaultSplittable ?? true }
}

export function newItem(id: string, title: string, kind: string, p: Preferences): Item {
  return { id, title:title.trim(), kind, description:'', location:null, relatedCourseId:null, status:'PENDING',
    deadlineAt:null, estimatedMinutes:null, remainingMinutes:null, priority:50, prioritySource:'AUTO',
    sessionPolicy:policy(p), revision:1, earliestStartAt:null, executionWindows:[], reminderMinutes:null, importance:50 }
}

export function newBlock(id: string, item: Item, a: number, b: number, stepId: string | null = null): Block {
  return { id, itemId:item.id, stepId, startAt:iso(a), endAt:iso(b),
    mobility:item.kind === 'FIXED' ? 'IMMUTABLE' : 'MOVABLE', source:'USER', status:'ACTIVE', revision:1 }
}

// The wire snapshot excludes private sources, past completions, cancelled items and views.
export function snapshot(state: State, now: number, days = 7): Snapshot {
  const s = copy(state.schedule)
  s.now = iso(now)
  s.horizonEnd = iso(now + Math.min(Math.max(days, 1), 30) * DAY)
  const items = new Set(s.items.filter(i => live(i.status)).map(i => i.id))
  s.items = s.items.filter(i => items.has(i.id))
  for (const i of s.items) {
    if (i.relatedCourseId && !items.has(i.relatedCourseId)) i.relatedCourseId = null
  }
  s.steps = s.steps.filter(i => items.has(i.itemId))
  const steps = new Set(s.steps.map(i => i.id))
  s.dependencies = s.dependencies.filter(d => steps.has(d.predecessorId) && steps.has(d.successorId))
  s.courseRules = s.courseRules.filter(r => items.has(r.itemId))
  const rules = new Set(s.courseRules.map(r => r.id))
  s.courseExceptions = s.courseExceptions.filter(e => rules.has(e.ruleId))
  s.blocks = s.blocks.filter(b => items.has(b.itemId) && b.source !== 'COURSE' &&
    (b.status === 'ACTIVE' || b.status === 'BLOCKED') &&
    ms(b.endAt) + (b.mobility==='IMMUTABLE'?(s.preferences.bufferMinutes ?? 0)*MINUTE:0) > now)
  s.dailyUsage=usageFor(state,now)
  return s
}

export function usageFor(state:State,now:number):DailyUsage[] {
  const s=state.schedule
  const today=dateKey(now,s.preferences.timezone)
  const usage = new Map<string, number>()
  const tasks = new Set(state.schedule.items.filter(i=>i.kind==='FLEXIBLE'||i.kind==='PROJECT').map(i=>i.id))
  for (const e of state.completions) {
    if (!e.actualMinutes || e.revokedAt !== null || !tasks.has(e.itemId)) continue
    const day = dateKey(e.completedAt, s.preferences.timezone)
    if (day < today || e.completedAt>now) continue
    usage.set(day, Math.min(1440,(usage.get(day) ?? 0) + e.actualMinutes))
  }
  return Array.from(usage, ([localDate, minutes]) => ({localDate, minutes}))
}
