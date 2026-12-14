import type { Action, State, Change, Options } from './State'
import { copy } from './State'
import type { Block, CalendarHint, CourseException, CourseRule, Dependency, Item, Preferences, Semester, Step, Unscheduled } from './Contracts'
import { requireRule } from './Rules'
import { endSlots, reopen } from './Lifecycle'
import { iso, ms, occupied } from './Time'

interface StepOrder {
  itemId:string
  ids:string[]
}

function orders(rows:Step[],other:Step[]):StepOrder[] {
  function grouped(steps:Step[]):Map<string,string[]> {
    const groups=new Map<string,string[]>()
    for(const step of steps) {
      let ids=groups.get(step.itemId)
      if(!ids) {
        ids=[]
        groups.set(step.itemId,ids)
      }
      ids.push(step.id)
    }
    return groups
  }
  const a=grouped(rows),b=grouped(other)
  const keys=new Set([...a.keys(),...b.keys()])
  const output:StepOrder[]=[]
  for(const itemId of keys) {
    const list=a.get(itemId) ?? []
    if (!equal(list,b.get(itemId) ?? [])) output.push({itemId,ids:list})
  }
  return output
}

export interface ChangeNotes {
  repeatedSource:boolean
  similar:number
  deferred:boolean
  missingInfo:number
  unscheduled:Unscheduled[]
  explanation:string
  warnings:string[]
}

export interface Delta {
  notes?:ChangeNotes
  stepOrder?:StepOrder[]
  items: Item[]
  steps: Step[]
  blocks: Block[]
  courseRules: CourseRule[]
  courseExceptions: CourseException[]
  semesters: Semester[]
  pendingCalendars?: CalendarHint[]
  dependencies: Dependency[]
  preferences?: Preferences
  options?: Options
  deleted: Record<string,number>
  description: string
  target: string
  sourceIds: Record<string,string>
}

export function equal(a: unknown,b: unknown): boolean {
  if (a===b) return true
  if (!a || !b || typeof a!=='object' || typeof b!=='object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const x=a as Record<string,unknown>, y=b as Record<string,unknown>
  const keys=Object.keys(x)
  return keys.length===Object.keys(y).length && keys.every(k=>equal(x[k],y[k]))
}

function diff<T extends {id:string}>(a:T[],b:T[]): T[] {
  const map=new Map(b.map(x=>[x.id,x]))
  return a.filter(v=>!equal(v,map.get(v.id)))
}

function normalize(obj:Item | Step):void {
  obj.earliestStartAt=obj.earliestStartAt ? iso(ms(obj.earliestStartAt)) : null
  obj.executionWindows=obj.executionWindows ?? []
  if (obj.deadlineAt) obj.deadlineAt=iso(ms(obj.deadlineAt))
}

function bump<T extends {id:string,revision:number}>(a:T[],b:T[]):void {
  const old=new Map(a.map(v=>[v.id,v]))
  for (const x of b) {
    const before=old.get(x.id)
    x.revision=before?.revision ?? 1
    if (before && !equal(x,before)) x.revision++
  }
}

export function normalizeUpdates(previous: State,next: State):void {
  const s=next.schedule, p=previous.schedule
  for (const i of s.items) {
    normalize(i)
    if(!i.pendingCourses?.length) delete i.pendingCourses
    if(!i.pendingTime) delete i.pendingTime
    i.importance=i.importance ?? 50
    i.reminderMinutes=i.reminderMinutes ?? null
  }
  for (const v of s.steps) normalize(v)
  for (const b of s.blocks) {
    b.startAt=iso(ms(b.startAt))
    b.endAt=iso(ms(b.endAt))
  }
  for (const r of s.courseRules) r.weeks.sort((a,b)=>a-b)
  for (const e of s.courseExceptions) {
    if (e.startAt) e.startAt=iso(ms(e.startAt))
    if (e.endAt) e.endAt=iso(ms(e.endAt))
  }
  bump(p.items,s.items)
  bump(p.steps,s.steps)
  bump(p.blocks,s.blocks)
  bump(p.courseRules,s.courseRules)
  bump(p.courseExceptions,s.courseExceptions)
  next.messages=next.messages.slice(-20)
}

export function delta(a: State,b: State,action:Action):Delta {
  const x=a.schedule,y=b.schedule
  const items=diff(x.items,y.items)
  const deleted:Record<string,number>={}, sourceIds:Record<string,string>={}
  for (const i of items) {
    if (a.deleted[i.id]) deleted[i.id]=a.deleted[i.id]
    if (a.sourceIds[i.id]) sourceIds[i.id]=a.sourceIds[i.id]
  }
  const record=action.approvedDraft
  const draft=record?.draft
  const notes:ChangeNotes|undefined=x.revision>y.revision && (draft || action.plan)?{
    repeatedSource:!!record?.repeatedSource,
    similar:draft?.ambiguities.filter(v=>v.field==='duplicate').length ?? 0,
    deferred:!!draft?.planDeferred,
    missingInfo:items.filter(i=>!!i.pendingTime || !!i.pendingCourses?.length).length,
    unscheduled:action.plan?.unscheduled ?? [],
    explanation:action.plan?.explanation ?? '',
    warnings:Array.from(new Set([...(draft?.notices ?? []),...(action.plan?.warnings ?? [])])).slice(0,8)
  }:undefined
  return {items,notes,stepOrder:orders(x.steps,y.steps),steps:diff(x.steps,y.steps),blocks:diff(x.blocks,y.blocks),courseRules:diff(x.courseRules,y.courseRules),
    courseExceptions:diff(x.courseExceptions,y.courseExceptions),semesters:diff(x.semesters,y.semesters),
    pendingCalendars:diff(x.pendingCalendars ?? [],y.pendingCalendars ?? []),
    dependencies:x.dependencies.filter(d=>!y.dependencies.some(o=>equal(o,d))),
    preferences:equal(x.preferences,y.preferences)?undefined:x.preferences,options:equal(a.options,b.options)?undefined:a.options,
    deleted,sourceIds,description:action.description,target:action.target}
}

export function parseDelta(text:string):Delta {
  return JSON.parse(text) as Delta
}

export function fixedBefore(change:Change,itemId:string):Block | undefined {
  return parseDelta(change.before).blocks.find(b=>b.itemId===itemId && b.mobility==='IMMUTABLE' && occupied(b))
}

function reverse<T extends {id:string}>(current:T[],before:T[],after:T[],optional=false):T[] {
  const out=current.slice()
  for (const n of after) {
    const position=out.findIndex(x=>x.id===n.id)
    if (position<0 || !equal(out[position],n)) {
      requireRule(optional,'这项内容后来有修改，无法直接撤销')
      continue
    }
    const old=before.find(x=>x.id===n.id)
    if (old) out[position]=copy(old)
    else out.splice(position,1)
  }
  for (const old of before.filter(x=>!after.some(y=>y.id===x.id))) {
    requireRule(!out.some(x=>x.id===old.id),'内容已恢复')
    out.push(copy(old))
  }
  return out
}

// Invert just the affected records, and compare their current post-images first.
export function compensate(state:State,change:Change,action:Action):void {
  requireRule(!change.undoneBy,'该变更已撤销')
  const prev=parseDelta(change.before),next=parseDelta(change.after)
  const s=state.schedule
  if (['FINISH','STEP_FINISH'].includes(change.type)) {
    const step=next.steps.find(x=>x.status==='COMPLETED')
    const id=step?.itemId ?? next.items.find(i=>i.status==='COMPLETED')?.id
    requireRule(id && state.completions.some(e=>e.operationId===change.id+(step?':step':':item') && !e.revokedAt),
      '这次完成已撤销')
    reopen(state,action,id,step?.id ?? null,fixedBefore(change,id))
    return
  }
  requireRule(!['REOPEN','UNDO','REMOVE_HISTORY','ACTUAL','ACK_PROGRESS','EXPIRE','RESET','RESTORE'].includes(change.type),'此项变更不支持撤销')
  // New items are soft-deleted so later references and historical audit records survive.
  const created=next.items.filter(i=>!prev.items.some(p=>p.id===i.id))
  const createdIds=new Set(created.map(i=>i.id))
  for (const row of created) {
    const i=s.items.find(i=>i.id===row.id)
    requireRule(i && equal(i,row) && !state.completions.some(e=>e.itemId===i.id && !e.revokedAt),
      '导入内容已完成或修改，请在详情中处理')
    i.status='CANCELLED'
    state.deleted[i.id]=action.at
    endSlots(s.blocks,i.id,null,action.at,false)
  }
  s.items=reverse(s.items,prev.items,next.items.filter(i=>!createdIds.has(i.id)))
  for (const i of prev.items) {
    if (prev.deleted[i.id]) state.deleted[i.id]=prev.deleted[i.id]
    else delete state.deleted[i.id]
    if (prev.sourceIds[i.id]) state.sourceIds[i.id]=prev.sourceIds[i.id]
    else delete state.sourceIds[i.id]
  }
  for (const row of next.stepOrder ?? []) {
    if(!createdIds.has(row.itemId))requireRule(equal(s.steps.filter(x=>x.itemId===row.itemId).map(x=>x.id),row.ids),
      '步骤顺序后来有变化，无法直接撤销')
  }
  s.steps=reverse(s.steps,prev.steps,next.steps.filter(v=>!createdIds.has(v.itemId)))
  for(const row of prev.stepOrder ?? []) {
    if(createdIds.has(row.itemId))continue
    const ordered=row.ids.map(id=>s.steps.find(x=>x.id===id)!)
    requireRule(ordered.every(v=>!!v),'无法恢复原步骤顺序')
    let n=0
    s.steps=s.steps.map(x=>x.itemId===row.itemId?ordered[n++]:x)
  }
  // Also remove rules for newly imported courses. A new term may be undone with them.
  s.courseRules=reverse(s.courseRules,prev.courseRules,next.courseRules)
  s.pendingCalendars=reverse(s.pendingCalendars ?? [],prev.pendingCalendars ?? [],next.pendingCalendars ?? [])
  s.courseExceptions=reverse(s.courseExceptions,prev.courseExceptions,next.courseExceptions)
  s.semesters=reverse(s.semesters,prev.semesters,next.semesters)
  for (const i of s.items) if (createdIds.has(i.id)) {
    for (const r of i.pendingCourses ?? []) r.semesterId=null
  }
  s.dependencies=s.dependencies.filter(d=>!next.dependencies.some(e=>equal(e,d)))
  const usable=new Set(s.steps.filter(x=>x.status!=='CANCELLED').map(x=>x.id))
  for(const edge of prev.dependencies) {
    requireRule(usable.has(edge.predecessorId) && usable.has(edge.successorId),
      '关联步骤已移除，无法恢复这条前置关系')
    if(!s.dependencies.some(e=>equal(e,edge)))s.dependencies.push(edge)
  }
  const previousBlocks=prev.blocks.filter(b=>b.mobility!=='MOVABLE' || ms(b.startAt)>=action.at)
  const nextBlocks=next.blocks.filter(b=>!createdIds.has(b.itemId) && (b.mobility!=='MOVABLE' || ms(b.startAt)>=action.at))
  s.blocks=reverse(s.blocks,previousBlocks,nextBlocks,true)
  if (prev.preferences && next.preferences) {
    requireRule(equal(s.preferences,next.preferences),'偏好后来有修改，请手动调整')
    s.preferences=prev.preferences
  }
  if (prev.options && next.options) {
    requireRule(equal(state.options,next.options),'设置后来有修改，请手动调整')
    state.options=prev.options
  }
}
