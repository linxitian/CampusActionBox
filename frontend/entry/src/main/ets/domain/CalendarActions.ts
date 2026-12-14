import type { Action,State } from './State'
import type { Block, Item } from './Contracts'
import { newBlock,newItem } from './State'
import { calendar, occupied, ms, iso, live, MINUTE, dateKey, minuteOf } from './Time'
import { requireRule } from './Rules'
import { cancel,findItem } from './Lifecycle'
import { remaining,executionMinutes } from './Availability'
import { localInput,parseTime } from './Views'
import { numberField } from './Editor'

export interface QuickValues {
  slot:string
  title:string
  location:string
  text:string
  start:string
  end:string
  lead:string
  due:string
  assign:string
  step:string
  lock:boolean
}

export function locateBlock(s:State,id:string,near:number):Block|undefined {
  const raw=s.schedule.blocks.find(b=>b.id===id)
  if(raw)return raw
  return calendar(s.schedule,near-60000,near+60000,true).find(b=>b.id===id)
}

export function initialQuick(state:State,slot:string,start:number,end:number):QuickValues {
  const b=slot?locateBlock(state,slot,start):undefined
  requireRule(!slot || b,'安排已变化，请重新选择')
  const item=b?findItem(state,b.itemId):undefined
  const p=state.schedule.preferences
  const exception=state.schedule.courseExceptions.find(e=>e.ruleId+':'+e.originalLocalDate===slot)
  const rule=state.schedule.courseRules.find(v=>slot.startsWith(v.id+':'))
  return {slot,title:item?.title ?? '',location:exception?.location ?? rule?.location ?? item?.location ?? '',
    text:item?.description ?? '',start:localInput(start,p.timezone),end:localInput(end,p.timezone),
    lead:item?.reminderMinutes==null?'':String(item.reminderMinutes),
    due:item?.deadlineAt?localInput(ms(item.deadlineAt),p.timezone):'',assign:'',step:b?.stepId ?? '',lock:b?.mobility==='LOCKED'}
}

export function availableAssignments(state:State,now:number):Item[] {
  const s=state.schedule
  return s.items.filter(i=>{
    if(!live(i.status) || !['FLEXIBLE','PROJECT'].includes(i.kind))return false
    const minutes=executionMinutes(s,i.id,now)
    if(i.pendingTime && !remaining(i) && !minutes)return true
    return remaining(i)>minutes
  })
}

export function changeOccurrence(state:State,slot:string,id:string,start:number,end:number,place:string,skip:boolean):void {
  const s=state.schedule
  const rule=s.courseRules.find(r=>slot.startsWith(r.id+':'))
  requireRule(rule,'课次已变化，请重新打开课表')
  const day=slot.slice(rule.id.length+1)
  const previous=s.courseExceptions.find(e=>e.ruleId===rule.id && e.originalLocalDate===day)
  if (previous) s.courseExceptions=s.courseExceptions.filter(e=>e.id!==previous.id)
  requireRule(skip || end>start,'请核对调课时间')
  s.courseExceptions.push({id:previous?.id ?? id,ruleId:rule.id,originalLocalDate:day,
    action:skip?'CANCEL':'MOVE',startAt:skip?null:iso(start),endAt:skip?null:iso(end),
    location:place||null,revision:previous?.revision ?? 1})
}

export function quickSave(state:State,cmd:Action,form:QuickValues,origin:number,id:string,slotId:string):void {
  const s=state.schedule,p=s.preferences
  if (!form.slot && !form.assign && (!form.start.trim() || !form.end.trim())) {
    const left=form.start.trim()?parseTime(form.start,p.timezone):null
    const right=form.end.trim()?parseTime(form.end,p.timezone):null
    const item=newItem(id,form.title.trim() || form.location.trim() || '未命名日程','FIXED',p)
    item.location=form.location.trim() || null
    item.description=form.text
    item.reminderMinutes=form.lead.trim()?numberField(form.lead,-1,43200,'提前提醒分钟'):null
    item.deadlineAt=form.due.trim()?iso(parseTime(form.due,p.timezone)):null
    item.pendingTime={localDate:left!==null?dateKey(left,p.timezone):right!==null?dateKey(right,p.timezone):null,
      startMinute:left===null?null:minuteOf(left,p.timezone),endMinute:right===null?null:minuteOf(right,p.timezone),
      minutes:null,relativeDay:null}
    s.items.push(item)
    cmd.target=id
    cmd.type='ADD_FIXED'
    cmd.reason='FIXED_CHANGED'
    cmd.skipReplan=true
    cmd.description=left!==null?'已在课表标出开始时间':'日程已保存，可在信息待定中补充'
    return
  }
  const a=parseTime(form.start,p.timezone),z=parseTime(form.end,p.timezone)
  requireRule(a<z,'结束时间应晚于开始时间')
  const existing=form.slot?locateBlock(state,form.slot,origin):undefined
  requireRule(!form.slot || existing && occupied(existing),'安排已变化，请重新选择')
  if(existing?.source==='COURSE'){
    changeOccurrence(state,form.slot,slotId,a,z,form.location,false)
    cmd.reason='COURSE_CHANGED'
    cmd.target=existing.itemId
    return
  }
  const item=existing?findItem(state,existing.itemId):form.assign?findItem(state,form.assign):
    newItem(id,form.title,'FIXED',p)
  requireRule(live(item.status),'事项已结束')
  if(!existing && !form.assign) s.items.push(item)
  if(!form.assign) {
    requireRule(form.title.trim(),'请填写安排名称')
    item.title=form.title.trim()
    item.location=form.location.trim() || null
    item.description=form.text
    item.reminderMinutes=form.lead.trim()?numberField(form.lead,-1,43200,'提前提醒分钟'):null
    item.deadlineAt=form.due.trim()?iso(parseTime(form.due,p.timezone)):null
  }
  const step=form.step || null
  if (item.kind!=='FIXED') {
    requireRule(a>=cmd.at,'请使用未来的空档')
    const children=s.steps.filter(t=>t.itemId===item.id && live(t.status))
    requireRule(!children.length || children.some(t=>t.id===step),'请选择需要安排的步骤')
    if(form.assign) {
      if(item.pendingTime && !remaining(item) && !children.length) {
        item.estimatedMinutes=item.remainingMinutes=(z-a)/MINUTE
      }
      delete item.pendingTime
    }
    cmd.type=existing?'MOVE':'PLACE'
    cmd.affected=[item.id]
  } else {
    cmd.reason='FIXED_CHANGED'
    cmd.type=existing?'EDIT_FIXED':'ADD_FIXED'
  }
  const block=existing ?? newBlock(slotId,item,a,z,step)
  if (existing) requireRule(ms(existing.endAt)>cmd.at || item.kind==='FIXED','此执行时段已经结束')
  block.startAt=iso(a)
  block.endAt=iso(z)
  block.source='USER'
  block.status='ACTIVE'
  block.mobility=item.kind==='FIXED'?'IMMUTABLE':form.lock?'LOCKED':'MOVABLE'
  if (!existing) s.blocks.push(block)
  cmd.target=block.id
}

export function moveSlot(state:State,cmd:Action,slot:string,from:number,start:number,end:number,id:string):void {
  const form=initialQuick(state,slot,from,end)
  form.start=localInput(start,state.schedule.preferences.timezone)
  quickSave(state,cmd,form,from,id,id)
}

export function deleteSlot(state:State,cmd:Action,slot:string,atTime:number,whole:boolean,id:string):void {
  const b=locateBlock(state,slot,atTime)
  requireRule(b && occupied(b),'安排已经变化')
  const s=state.schedule
  if (b.source==='COURSE') {
    cmd.reason='COURSE_CHANGED'
    if (whole) {
      const rule=s.courseRules.find(r=>slot.startsWith(r.id+':'))
      requireRule(rule,'课程周期不存在')
      if(s.courseRules.filter(r=>r.itemId===b.itemId).length===1 && !findItem(state,b.itemId).pendingCourses?.length) cancel(state,b.itemId,cmd.at,true)
      else {
        s.courseRules=s.courseRules.filter(r=>r.id!==rule.id)
        s.courseExceptions=s.courseExceptions.filter(e=>e.ruleId!==rule.id)
      }
    } else changeOccurrence(state,slot,id,0,0,'',true)
  } else if (whole || b.mobility==='IMMUTABLE') {
    cancel(state,b.itemId,cmd.at,true)
    cmd.reason=b.mobility==='IMMUTABLE'?'FIXED_CHANGED':'ITEM_CHANGED'
  } else {
    b.status='CANCELLED'
    cmd.affected=[b.itemId]
  }
}
