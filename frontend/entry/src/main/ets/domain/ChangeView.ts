import type { Block, CourseRule, CourseException, Step, Snapshot } from './Contracts'
import type { Change } from './State'
import { parseDelta } from './Changes'
import { dateKey, hm, minuteOf, ms, periodLabel, teachingWeeks } from './Time'
import { DAYS, duration, reasonText } from './Views'

export interface ChangeLine {
  key:string
  itemId:string
  label:string
  timing:boolean
}

export interface ChangeCard {
  change:Change
  description:string
  lines:ChangeLine[]
  notes:string[]
  canUndo:boolean
  multiple:boolean
}

function span(start:string,end:string,zone:string):string {
  const day=dateKey(ms(start),zone),last=dateKey(ms(end),zone)
  return day+' '+hm(minuteOf(ms(start),zone))+'–'+(last===day?'':last+' ')+hm(minuteOf(ms(end),zone))
}

function blockText(b:Block,z:string):string {
  const state=b.status==='BLOCKED'?'（锁定冲突）':b.status==='COMPLETED'?'（已完成）':
    b.status==='CANCELLED' || b.status==='INVALIDATED'?'（已移除）':b.mobility==='LOCKED'?'（已锁定）':''
  return span(b.startAt,b.endAt,z)+state
}

function ruleText(r:CourseRule):string {
  return '周'+DAYS[r.weekday-1]+' 第 '+periodLabel(r.startPeriod,r.endPeriod)+' 节，'+
    [teachingWeeks(r.weeks),r.teacher,r.location].filter(Boolean).join(' · ')
}

function exceptionText(e:CourseException,z:string):string {
  return e.originalLocalDate+(e.startAt && e.endAt?' 调至 '+span(e.startAt,e.endAt,z)+(e.location?' · '+e.location:''):' 停课')
}

function stepText(x:Step):string {
  return x.title+' · '+duration(x.estimatedMinutes)+(x.status==='COMPLETED'?'（已完成）':
    x.status==='CANCELLED'?'（已取消）':x.remainingMinutes!==x.estimatedMinutes?'，剩余 '+duration(x.remainingMinutes):'')
}

function compare(before:string,after:string):string {
  return before && after && before!==after?before+' → '+after:after || before
}

// Prefer historical names from the command to later renames. Older records can omit notes.
export function changeCard(c:Change,s:Snapshot,focus=''):ChangeCard {
  const old=parseDelta(c.before),next=parseDelta(c.after),zone=s.preferences.timezone
  const lines:ChangeLine[]=[],notes:string[]=[]
  const owners=new Set<string>()
  function add(key:string,id:string,label:string,timing=false):void {
    if(id)owners.add(id)
    if(!focus || id===focus)lines.push({key,itemId:id,label,timing})
  }
  function itemName(id:string):string {
    return next.items.find(i=>i.id===id)?.title ?? old.items.find(i=>i.id===id)?.title ??
      s.items.find(i=>i.id===id)?.title ?? '原事项'
  }
  function findStep(id:string):Step|undefined {
    return next.steps.find(v=>v.id===id) ?? old.steps.find(v=>v.id===id) ?? s.steps.find(v=>v.id===id)
  }
  for(const i of next.items) {
    const prior=old.items.find(v=>v.id===i.id)
    const verb=next.deleted[i.id]?'删除':!prior?'新增':i.status==='CANCELLED'?'取消':
      i.status==='COMPLETED'?'完成':'更新'
    add('item:'+i.id,i.id,verb+' · '+compare(prior?.title ?? '',i.title))
  }
  for(const i of old.items)if(!next.items.some(v=>v.id===i.id))add('item:'+i.id,i.id,'移除 · '+i.title)
  for(const x of next.steps) {
    const prior=old.steps.find(v=>v.id===x.id)
    add('step:'+x.id,x.itemId,(prior?'更新':'新增')+'步骤 · '+compare(prior?stepText(prior):'',stepText(x)))
  }
  for(const x of old.steps)if(!next.steps.some(v=>v.id===x.id))add('step:'+x.id,x.itemId,'移除步骤 · '+x.title)
  for(const row of next.stepOrder ?? []) {
    const before=old.stepOrder?.find(v=>v.itemId===row.itemId)?.ids
    if(before?.length && before.length===row.ids.length && before.every(id=>row.ids.includes(id))) {
      add('order:'+row.itemId,row.itemId,'步骤顺序 · '+row.ids.map(id=>findStep(id)?.title ?? '原步骤').join(' → '))
    }
  }
  for(const added of [true,false]) {
    for(const edge of (added?next:old).dependencies) {
      const from=findStep(edge.predecessorId),to=findStep(edge.successorId)
      add('edge:'+JSON.stringify([added,edge.predecessorId,edge.successorId]),to?.itemId ?? from?.itemId ?? '',
        (added?'新增':'移除')+'依赖 · '+(from?.title ?? '原步骤')+' → '+(to?.title ?? '原步骤'))
    }
  }
  for(const b of next.blocks) {
    const prior=old.blocks.find(v=>v.id===b.id)
    const name=b.stepId?findStep(b.stepId)?.title ?? itemName(b.itemId):itemName(b.itemId)
    const start=prior?blockText(prior,zone):''
    const end=blockText(b,zone)
    const sameDay=!!prior && start.slice(0,10)===end.slice(0,10)
    const detail=sameDay && start!==end?start+' → '+end.slice(11):compare(start,end)
    add('block:'+b.id,b.itemId,(prior?'调整':'新增')+'时段 · '+name+'\n'+detail,true)
  }
  for(const b of old.blocks)if(!next.blocks.some(v=>v.id===b.id)) {
    add('block:'+b.id,b.itemId,'移除时段 · '+itemName(b.itemId)+'\n'+blockText(b,zone),true)
  }
  for(const r of next.courseRules) {
    const prior=old.courseRules.find(v=>v.id===r.id)
    add('rule:'+r.id,r.itemId,(prior?'更新':'新增')+'课表 · '+itemName(r.itemId)+'\n'+
      compare(prior?ruleText(prior):'',ruleText(r)),true)
  }
  for(const r of old.courseRules)if(!next.courseRules.some(v=>v.id===r.id)) {
    add('rule:'+r.id,r.itemId,'移除课表 · '+itemName(r.itemId)+'\n'+ruleText(r),true)
  }
  function courseId(ruleId:string):string {
    return next.courseRules.find(r=>r.id===ruleId)?.itemId ?? old.courseRules.find(r=>r.id===ruleId)?.itemId ??
      s.courseRules.find(r=>r.id===ruleId)?.itemId ?? ''
  }
  for(const e of next.courseExceptions) {
    const prior=old.courseExceptions.find(v=>v.id===e.id)
    const id=courseId(e.ruleId)
    add('exception:'+e.id,id,itemName(id)+' · '+compare(prior?exceptionText(prior,zone):'',exceptionText(e,zone)),true)
  }
  for(const e of old.courseExceptions)if(!next.courseExceptions.some(v=>v.id===e.id)) {
    const id=courseId(e.ruleId)
    add('exception:'+e.id,id,itemName(id)+' · 已移除 '+exceptionText(e,zone),true)
  }
  for(const term of next.semesters) {
    add('term:'+term.id,'','学期 · '+term.name+'，'+term.week1Monday+' 起 '+term.weekCount+' 周，每天 '+term.periods.length+' 节',true)
  }
  const n=next.notes
  if(n) {
    if(!focus) {
      if(n.repeatedSource)notes.push('来源重复，已按选择另存一份')
      if(n.similar)notes.push(n.similar+' 项与已有内容相似')
      if(n.missingInfo)notes.push(n.missingInfo+' 项信息待定，补充后可完整生效')
      if(n.deferred)notes.push('已保存事项，时间规划待重试')
      if(n.explanation && n.explanation!==next.description)notes.push(n.explanation)
      notes.push(...n.warnings)
    }
    for(const u of n.unscheduled) {
      const name=u.stepId?findStep(u.stepId)?.title ?? itemName(u.itemId):itemName(u.itemId)
      add('pending:'+JSON.stringify([u.itemId,u.stepId]),u.itemId,name+' · '+duration(u.remainingMinutes)+' 待安排，'+reasonText(u.reason))
    }
  }
  const canUndo=!c.undoneBy && !['UNDO','REOPEN','RESET','RESTORE','REMOVE_HISTORY','ACTUAL','EXPIRE','ACK_PROGRESS','TIMEZONE'].includes(c.type)
  return {change:c,description:next.description,lines,notes:Array.from(new Set(notes)),canUndo,
    multiple:owners.size>1 || !!next.preferences || !!next.semesters.length}
}

export function lastAdjustment(changes:Change[],s:Snapshot,focus=''):ChangeCard|undefined {
  for(const c of changes) {
    if(c.undoneBy || ['FINISH','STEP_FINISH','EXPIRE','REMOVE_HISTORY','RESET','RESTORE'].includes(c.type))continue
    const card=changeCard(c,s,focus)
    card.lines=card.lines.filter(r=>r.timing)
    if(card.lines.length)return c.type==='UNDO'?undefined:card
  }
  return undefined
}
