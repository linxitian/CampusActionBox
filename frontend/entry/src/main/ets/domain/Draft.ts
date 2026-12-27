import type {
  AvailabilityRule, Item, Step, Block, CourseRule, Draft, DraftOperation, DeleteDraftObject, UpsertItem, UpsertBlock,
  UpsertStep, UpsertCourseRule, UpsertCourseException, PlanRequest
} from './Contracts'
import { snapshot, copy } from './State'
import type { DraftRecord, State, Action } from './State'
import { equal } from './Changes'
import { remember, threadKey } from './Dialogue'
import { applyCalendar, bindSemester, toSemester } from './Pending'
import { cancel, removeStep } from './Lifecycle'
import { requireRule, assertDomain, pruneCourseExceptions, restoreDeadlineLocks } from './Rules'
import { applyPlan, validatePlan } from './Planner'
import { merge, subtract } from './Availability'
import type { Span } from './Availability'
import { at, dateKey, inDay, ms, iso, live, MINUTE, occupied, weekday } from './Time'

export function draftItems(d:Draft):Item[] {
  return d.operations.filter(x=>x.op==='UPSERT_ITEM').map(x=>(x as UpsertItem).value)
}
export function draftSteps(d:Draft,itemId:string):Step[] {
  return d.operations.filter(x=>x.op==='UPSERT_STEP').map(x=>(x as UpsertStep).value).filter(x=>x.itemId===itemId)
}
export function draftRules(d:Draft,itemId:string):CourseRule[] {
  return d.operations.filter(x=>x.op==='UPSERT_COURSE_RULE').map(x=>(x as UpsertCourseRule).value).filter(r=>r.itemId===itemId)
}
export function draftBlocks(d:Draft,itemId:string):Block[] {
  return d.operations.filter(x=>x.op==='UPSERT_BLOCK').map(x=>(x as UpsertBlock).value).filter(b=>b.itemId===itemId)
}
// A raw note can resolve to an appointment. Keep its time together with the original item ID.
export function adoptAppointment(d:Draft,op:UpsertItem,answer:Draft):boolean {
  const id=op.value.id
  const item=draftItems(answer).find(i=>i.id===id)
  if(!item || item.kind!=='FIXED' || op.value.kind!=='FLEXIBLE' || !op.value.pendingTime ||
    draftSteps(d,id).length || draftBlocks(d,id).length || answer.ambiguities.some(q=>q.blocking))return false
  const blocks=answer.operations.filter(o=>o.op==='UPSERT_BLOCK' && (o as UpsertBlock).value.itemId===id) as UpsertBlock[]
  if(item.pendingTime) {
    if(blocks.length || item.pendingTime.startMinute===null || !item.pendingTime.localDate)return false
  } else if(blocks.length!==1 || blocks[0].expectedRevision!==null || blocks[0].value.mobility!=='IMMUTABLE')return false
  op.value=copy(item)
  for(const block of blocks)d.operations.push(copy(block))
  return true
}
export function targetId(o:DraftOperation):string {
  if ('targetId' in o) return o.targetId
  if ('itemId' in o.value) return o.value.itemId
  return o.value.id
}
// The same result can cross JSON encoders with different field order or ISO offsets.
function stable(value:unknown):string {
  if(Array.isArray(value))return '['+value.map((v:unknown)=>stable(v)).join(',')+']'
  if(value && typeof value==='object') {
    const record=value as Record<string,unknown>
    return '{'+Object.keys(record).filter(k=>record[k]!==undefined).sort().map(k=>{
      const v=record[k]
      const time=k.endsWith('At') && typeof v==='string'?ms(v):NaN
      return JSON.stringify(k)+':'+stable(Number.isFinite(time)?time:v)
    }).join(',')+'}'
  }
  return JSON.stringify(value) ?? 'null'
}

// Compare each item's own content and ordered steps. Removing a preceding
// card must not highlight every following card.
export function cardContent(d:Draft,id:string,existing:Block[]=[]):string {
  const steps=draftSteps(d,id)
  const ids=new Set(steps.map(x=>x.id))
  const item=draftItems(d).find(i=>i.id===id)
  const slots:string[]=[]
  for(const o of d.plan?.operations ?? []) {
    const b='block' in o?o.block:existing.find(v=>v.id===o.blockId)
    if(!b || b.itemId!==id)continue
    const time='block' in o?o.block:'startAt' in o?o:undefined
    slots.push(stable([b.stepId,time?ms(time.startAt):null,time?ms(time.endAt):null]))
  }
  return stable([item,steps,draftRules(d,id),draftBlocks(d,id),slots.sort(),
    d.dependencies.filter(e=>ids.has(e.successorId)),d.ambiguities.filter(q=>q.targetId===id),
    item?.kind==='COURSE'?d.calendar:null])
}

export function changedTargets(before:Draft,after:Draft,existing:Block[]=[]):string[] {
  return draftItems(after).filter(i=>cardContent(before,i.id,existing)!==cardContent(after,i.id,existing)).map(i=>i.id)
}

export function drop(d:Draft,id:string,savedSteps:Step[]=[]):void {
  d.plan=null
  const steps=new Set(draftSteps(d,id).map(x=>x.id))
  for (const step of savedSteps) if(step.itemId===id)steps.add(step.id)
  const rules=new Set(draftRules(d,id).map(r=>r.id))
  d.operations=d.operations.filter(o=>targetId(o)!==id &&
    !('targetType' in o && o.targetType==='STEP' && steps.has(o.targetId)) &&
    !(o.op==='UPSERT_COURSE_EXCEPTION' &&
    rules.has((o as UpsertCourseException).value.ruleId)))
  d.dependencies=d.dependencies.filter(e=>!steps.has(e.predecessorId) && !steps.has(e.successorId))
  d.dependencyReplaceItemIds=d.dependencyReplaceItemIds.filter(x=>x!==id)
  d.ambiguities=d.ambiguities.filter(a=>a.targetId!==id && !steps.has(a.targetId??'') && !rules.has(a.targetId??''))
  for (const i of draftItems(d)) if (i.relatedCourseId===id) i.relatedCourseId=null
}

function upsert<T extends {id:string;revision:number}>(rows:T[],v:T,expected:number|null):void {
  const n=rows.findIndex(x=>x.id===v.id)
  if (expected===null) {
    requireRule(n===-1 && v.revision===1,'存在重复条目，请重新识别')
    rows.push(copy(v))
  } else {
    requireRule(n>=0 && rows[n].revision===expected,'预览中的对象已更改，请重新核对')
    rows[n]=copy(v)
  }
}

export function overlay(state:State,draft:Draft,now:number):State {
  requireRule(draft.baseRevision===state.schedule.revision,'日程已更新，请重新生成预览')
  requireRule(!draft.ambiguities.some(a=>a.blocking),'还有需要核对的字段')
  const result=copy(state)
  const s=result.schedule
  applyCalendar(result,draft)
  const seen=new Set<string>()
  for (const o of draft.operations) {
    const k=('targetType' in o?o.targetType:o.op.slice(7))+':'+('targetId' in o?o.targetId:o.value.id)
    requireRule(!seen.has(k),'同一对象出现重复修改')
    seen.add(k)
    switch (o.op) {
      case 'UPSERT_ITEM': {
        const v=(o as UpsertItem).value
        const old=s.items.find(x=>x.id===v.id)
        requireRule(v.status==='PENDING' && !old || old && live(old.status) && v.status===old.status &&
          (old.kind===v.kind || old.kind==='FLEXIBLE' && v.kind==='FIXED' && old.pendingTime &&
          !s.steps.some(x=>x.itemId===v.id) && (v.pendingTime?
          !!v.pendingTime.localDate && v.pendingTime.startMinute!==null:
          draftBlocks(draft,v.id).some(b=>b.mobility==='IMMUTABLE'))),
          '不能通过识别改写完成状态或已有安排的时间规则')
        upsert(s.items,v,o.expectedRevision)
        break
      }
      case 'UPSERT_STEP': {
        const x=(o as UpsertStep).value
        const old=s.steps.find(v=>v.id===x.id)
        requireRule(old?old.itemId===x.itemId && old.status===x.status:x.status==='PENDING','步骤状态已变化')
        if (old && !live(old.status)) {
          requireRule(old.status==='COMPLETED' && old.revision===o.expectedRevision && old.title===x.title &&
            old.estimatedMinutes===x.estimatedMinutes && old.remainingMinutes===x.remainingMinutes,
            '已完成步骤不能改写')
        } else upsert(s.steps,x,o.expectedRevision)
        break
      }
      case 'UPSERT_BLOCK': {
        const b=(o as UpsertBlock).value
        const old=s.blocks.find(v=>v.id===b.id)
        requireRule(b.status==='ACTIVE' && b.source!=='COURSE' && (!old ||
          (occupied(old) && old.itemId===b.itemId && old.stepId===b.stepId && old.mobility===b.mobility &&
           old.mobility!=='LOCKED')),'不能通过识别修改锁定或历史时间')
        requireRule(ms(b.endAt)>now,'建议的时段已经结束')
        upsert(s.blocks,b,o.expectedRevision)
        break
      }
      case 'UPSERT_COURSE_RULE':
        upsert(s.courseRules,(o as UpsertCourseRule).value,o.expectedRevision)
        break
      case 'UPSERT_COURSE_EXCEPTION':
        upsert(s.courseExceptions,(o as UpsertCourseException).value,o.expectedRevision)
        break
      case 'DELETE_OBJECT': {
        const op=o as DeleteDraftObject
        const id=op.targetId
        const rows=[s.items,s.steps,s.blocks,s.courseRules,s.courseExceptions][
          ['ITEM','STEP','BLOCK','COURSE_RULE','COURSE_EXCEPTION'].indexOf(op.targetType)]
        requireRule(rows && rows.some(x=>x.id===id && x.revision===op.expectedRevision),'取消对象已经更新')
        if(op.targetType==='ITEM') cancel(result,id,now)
        if(op.targetType==='STEP') {
          const step=s.steps.find(v=>v.id===id)!
          requireRule(draftItems(draft).some(item=>item.id===step.itemId),'请先核对待删除步骤所属的任务')
          requireRule(!s.blocks.some(b=>b.stepId===id && occupied(b) && ms(b.endAt)>now &&
            (b.mobility!=='MOVABLE'||ms(b.startAt)<now)),'请先处理该步骤已开始或锁定的时段')
          removeStep(result,step,now)
        }
        if(op.targetType==='BLOCK') {
          const b=s.blocks.find(v=>v.id===id)!
          requireRule(b.mobility==='MOVABLE','不可删除受保护时段')
          b.status='CANCELLED'
        }
        if(op.targetType==='COURSE_RULE') {
          s.courseRules=s.courseRules.filter(x=>x.id!==id)
          s.courseExceptions=s.courseExceptions.filter(x=>x.ruleId!==id)
        }
        if(op.targetType==='COURSE_EXCEPTION')s.courseExceptions=s.courseExceptions.filter(x=>x.id!==id)
        break
      }
      default: throw Error('无法识别的草稿操作')
    }
  }
  for(const item of draftItems(draft)) {
    const ordered=draftSteps(draft,item.id)
    if(!ordered.length)continue
    const ids=new Set(ordered.map(x=>x.id))
    const rows=new Map(s.steps.filter(x=>ids.has(x.id)).map(x=>[x.id,x]))
    let k=0
    s.steps=s.steps.map(x=>ids.has(x.id)?rows.get(ordered[k++].id)!:x)
    if (!state.schedule.steps.some(x=>x.itemId===item.id && x.status!=='CANCELLED')) {
      for (const b of s.blocks.filter(b=>b.itemId===item.id && !b.stepId && occupied(b) && ms(b.endAt)>now)) {
        requireRule(b.mobility==='MOVABLE' && ms(b.startAt)>=now,'请先处理父任务已开始或锁定的时段')
        b.status='INVALIDATED'
      }
    }
    const children=s.steps.filter(x=>x.itemId===item.id && x.status!=='CANCELLED')
    const parent=s.items.find(v=>v.id===item.id)!
    parent.estimatedMinutes=children.reduce((n,x)=>n+x.estimatedMinutes,0)
    parent.remainingMinutes=children.reduce((n,x)=>n+(live(x.status)?x.remainingMinutes:0),0)
  }
  const stepMap=new Map(s.steps.map(x=>[x.id,x.itemId]))
  const parents=new Set(draft.dependencyReplaceItemIds)
  requireRule(draft.dependencies.every(e=>parents.has(stepMap.get(e.predecessorId) ?? '') &&
    stepMap.get(e.predecessorId)===stepMap.get(e.successorId)),'依赖关系超出此次修改范围')
  s.dependencies=s.dependencies.filter(e=>!parents.has(stepMap.get(e.predecessorId) ?? '')).concat(copy(draft.dependencies))
  const changed=new Set(draft.operations.filter(o=>o.op==='UPSERT_COURSE_RULE' && o.expectedRevision!==null)
    .map(o=>(o as UpsertCourseRule).value.id))
  if(changed.size)pruneCourseExceptions(s,changed)
  const term=toSemester(draft.calendar)
  if(term && draftItems(draft).some(i=>i.kind==='COURSE'))bindSemester(s,term,false)
  assertDomain(s)
  restoreDeadlineLocks(state.schedule, s, now)
  return result
}

export function previewRequest(state:State,draft:Draft,now:number,requestId:string):PlanRequest {
  const proposal=overlay(state,draft,now)
  const s=snapshot(proposal,now,draft.plan?.horizonDays ?? 7)
  if (draft.temporaryPreferences) s.preferences=copy(draft.temporaryPreferences)
  if(draft.planItemId)requireRule(draft.wholePlan && draftItems(draft).some(i=>i.id===draft.planItemId),'请重新选择需要规划的任务')
  return {requestId,baseRevision:s.revision,reason:draft.wholePlan || !draft.operations.length?'MANUAL':'INITIAL',
    snapshot:s,affectedItemIds:draft.planItemId?[draft.planItemId]:[]}
}

export function isManual(record:DraftRecord):boolean {
  return record.manualPlan ?? (!record.images.length && !record.text && !record.hash)
}

// Both exact clock points and incomplete entries can be saved without an interval plan.
export function onlyUntimed(d:Draft):boolean {
  const items=draftItems(d)
  return !!items.length && !d.temporaryPreferences && items.every(i=>!!i.pendingTime || !!i.pendingCourses?.length) &&
    d.operations.every(o=>o.op==='UPSERT_ITEM' || o.op==='UPSERT_STEP')
}

export function repeatSource(state:State,hash:string):boolean {
  return !!hash && state.sources.some(src=>src.hash===hash &&
    Object.keys(state.sourceIds).some(id=>state.sourceIds[id]===src.id && !state.deleted[id]))
}

function preserveUsedDayOverrides(proposed:State,d:Draft):void {
  if (!d.temporaryPreferences || !d.plan?.operations.length) return
  const pref=proposed.schedule.preferences,zone=pref.timezone
  const movedIds=new Set<string>()
  for (const op of d.plan.operations) {
    if ('block' in op) movedIds.add(op.block.id)
    else if ('startAt' in op) movedIds.add(op.blockId)
  }
  const byDay=new Map<string,Span[]>()
  for (const b of proposed.schedule.blocks) {
    if (!movedIds.has(b.id) || b.status!=='ACTIVE') continue
    const a=ms(b.startAt),z=ms(b.endAt)
    if (a>=z) continue
    const day=dateKey(a,zone)
    const list=byDay.get(day) ?? []
    list.push({start:a,end:z})
    byDay.set(day,list)
  }
  for (const [day,spans] of byDay.entries()) {
    const dayStart=at(day,0,zone),dayEnd=at(inDay(day,1),0,zone)
    const rules=pref.rules.filter(r=>r.weekday===weekday(day) || r.localDate===day)
    const pick=(kind:string,dated:boolean):Span[]=>rules
      .filter(r=>r.kind===kind && (dated?r.localDate===day:r.localDate===null))
      .map(r=>({start:at(day,r.startMinute,zone),end:at(day,r.endMinute,zone)}))
    const permanent=subtract(merge(subtract(pick('AVAILABLE',false),pick('PROTECTED',false)).concat(pick('AVAILABLE',true))),pick('PROTECTED',true))
    const missing=subtract(merge(spans),permanent)
    if (!missing.length) continue
    const combined=merge(pick('AVAILABLE',true).concat(missing))
    pref.rules=pref.rules.filter(r=>!(r.localDate===day && r.kind==='AVAILABLE')).concat(
      combined.map(r=>({
        weekday:null,localDate:day,
        startMinute:Math.max(0,Math.floor((r.start-dayStart)/MINUTE)),
        endMinute:r.end>=dayEnd?1440:Math.min(1440,Math.ceil((r.end-dayStart)/MINUTE)),
        kind:'AVAILABLE',weight:100,reason:'本次延长时段'
      }))
    )
    const nextRules:AvailabilityRule[]=[]
    for (const r of pref.rules) {
      if (r.localDate===day && r.kind==='PROTECTED') {
        const left=subtract([{start:at(day,r.startMinute,zone),end:at(day,r.endMinute,zone)}],missing)
        for (const s of left) {
          nextRules.push({...r,startMinute:Math.floor((s.start-dayStart)/MINUTE),
            endMinute:s.end>=dayEnd?1440:Math.ceil((s.end-dayStart)/MINUTE)})
        }
      } else nextRules.push(r)
    }
    pref.rules=nextRules
  }
}

export function confirmDraft(state:State,action:Action,record:DraftRecord):void {
  const d=record.draft
  requireRule(d && action.draftId===record.id && action.draftVersion===record.version &&
    record.status==='READY' && equal(action.approvedDraft,record),'请确认最新预览')
  requireRule(d.operations.length || isManual(record),'没有可导入的事项')
  requireRule(onlyUntimed(d) || d.planDeferred && !d.plan && d.operations.length ||
    d.plan && (d.operations.length || d.plan.operations.length),'没有需要保存的变化')
  requireRule(record.repeatedSource || !repeatSource(state,record.hash),'已存在同一来源，请重新预览')
  const proposed=overlay(state,d,action.at)
  if (onlyUntimed(d)) {
    requireRule(!d.plan?.operations.length,'本次导入不占用时长，不能移动已有时段')
    action.skipReplan=true
    action.plan=undefined
  } else if (d.planDeferred && !d.plan) {
    action.plan=undefined
    action.affected=draftItems(d).map(i=>i.id)
  } else if(d.plan) {
    const req=previewRequest(state,d,action.at,d.plan.requestId)
    applyPlan(proposed,req,d.plan,action.at)
    preserveUsedDayOverrides(proposed,d)
    state.lastPlan=d.plan
    action.plan=d.plan
  }
  if (d.operations.length && !record.supplement && !record.manualPlan) {
    const kind=record.images.length?record.text?'MIXED':'IMAGE':'TEXT'
    proposed.sources.push({id:record.id,hash:record.hash,kind,text:record.text,
      images:state.options.keepImages || record.keepSourceImage?record.images:[],referenceAt:record.referenceAt,time:action.at})
    for (const i of draftItems(d)) proposed.sourceIds[i.id]=record.id
  }
  state.schedule=proposed.schedule
  state.options.termId=proposed.options.termId
  state.sources=proposed.sources
  state.sourceIds=proposed.sourceIds
  state.deleted=proposed.deleted
  if(d.conversation)remember(state,threadKey(d),d.conversation)
  if(d.notices?.length) state.messages.push(...d.notices)
}

export interface DiffRow {
  id:string
  itemId:string
  stepId:string|null
  label:string
  prior:string
  startAt:string
  endAt:string
  mutable:boolean
}
export function previewRows(state:State,d:Draft):DiffRow[] {
  const items=draftItems(d).concat(state.schedule.items)
  const steps=d.operations.filter(o=>o.op==='UPSERT_STEP').map(o=>(o as UpsertStep).value).concat(state.schedule.steps)
  const out:DiffRow[]=[]
  function add(b:Block,a:string,z:string,mutable:boolean,old:string):void {
    const name=steps.find(x=>x.id===b.stepId)?.title ?? items.find(i=>i.id===b.itemId)?.title ?? '已移除事项'
    out.push({id:b.id,itemId:b.itemId,stepId:b.stepId,label:name,prior:old,startAt:a,endAt:z,mutable})
  }
  for (const o of d.operations) {
    if (o.op==='UPSERT_BLOCK') {
      const b=(o as UpsertBlock).value
      const old=state.schedule.blocks.find(x=>x.id===b.id)
      add(b,b.startAt,b.endAt,false,old?.startAt ?? '')
    }
  }
  for (const o of d.plan?.operations ?? []) {
    if ('block' in o) add(o.block,o.block.startAt,o.block.endAt,true,'')
    else {
      const old=state.schedule.blocks.find(b=>b.id===o.blockId)
      if (old) add(old,'startAt' in o?o.startAt:'','endAt' in o?o.endAt:'','startAt' in o,old.startAt)
    }
  }
  return out.sort((a,b)=>a.startAt && b.startAt?ms(a.startAt)-ms(b.startAt):a.label.localeCompare(b.label))
}

export function changeSlot(state:State,d:Draft,slot:string,start:number,end:number,now:number):void {
  requireRule(d.plan,'请先生成建议时段')
  const op=d.plan.operations.find(o=>'block' in o?o.block.id===slot:o.blockId===slot)
  requireRule(op && ('block' in op || 'startAt' in op),'时段已变化')
  const row='block' in op ? op.block:op
  row.startAt=iso(start)
  row.endAt=iso(end)
  validatePlan(previewRequest(state,d,now,d.plan.requestId),d.plan)
}

export function editDependencies(d:Draft,stepId:string,ids:string[]):void {
  const step=d.operations.filter(o=>o.op==='UPSERT_STEP').map(o=>(o as UpsertStep).value).find(s=>s.id===stepId)
  requireRule(step,'未找到步骤')
  if (!d.dependencyReplaceItemIds.includes(step.itemId)) d.dependencyReplaceItemIds.push(step.itemId)
  d.dependencies=d.dependencies.filter(e=>e.successorId!==stepId)
  for (const id of ids) d.dependencies.push({predecessorId:id,successorId:stepId})
}
