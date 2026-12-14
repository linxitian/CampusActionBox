import type { Block, Item, Snapshot, Step, Unscheduled } from './Contracts'
import type { State } from './State'
import { executionMinutes, remaining } from './Availability'
import { calendar, dateKey, live, ms, MINUTE, occupied } from './Time'
import { dateTime, duration, parts, reasonText, timeLabel, windowLabel } from './Views'

export interface PlanDay {
  date:string
  blocks:Block[]
}

export function planDays(s:Snapshot,from:number,to:number,focus=''):PlanDay[] {
  const days:PlanDay[]=[]
  for (const b of calendar(s,from,to)) {
    if(focus && b.itemId!==focus)continue
    const date=dateKey(ms(b.startAt),s.preferences.timezone)
    if(!days.length || days[days.length-1].date!==date)days.push({date,blocks:[]})
    days[days.length-1].blocks.push(b)
  }
  return days
}

export function scheduledMinutes(days:PlanDay[],from:number,to:number):number {
  return days.reduce((n,d)=>n+d.blocks.reduce((sum,b)=>sum+(b.status==='ACTIVE'?
    Math.max(0,Math.min(ms(b.endAt),to)-Math.max(ms(b.startAt),from)):0),0),0)/MINUTE
}

export function dependencyText(s:Snapshot,stepId?:string|null):string {
  if(!stepId)return ''
  const names=s.dependencies.filter(e=>e.successorId===stepId)
    .map(e=>s.steps.find(x=>x.id===e.predecessorId && x.status!=='CANCELLED')?.title ?? '').filter(Boolean)
  return names.length?'先完成 '+names.join('、'):''
}

export function blockInfo(s:Snapshot,b:Block):string {
  const z=s.preferences.timezone
  return [timeLabel(b,z),b.status==='BLOCKED'?'锁定冲突':b.mobility==='LOCKED'?'已锁定':'',dependencyText(s,b.stepId)]
    .filter(Boolean).join(' · ')
}

// Always derive actual deficits from current progress. Older plans may describe a different scope or step order.
export function pendingWork(state:State,now:number,focus=''):Unscheduled[] {
  const rows:Unscheduled[]=[]
  const s=state.schedule
  for(const i of s.items) {
    if((focus && focus!==i.id) || state.deleted[i.id] || !live(i.status) || i.pendingTime ||
       !['FLEXIBLE','PROJECT'].includes(i.kind))continue
    const children=parts(s,i.id)
    const units:(Item|Step)[]=children.length?children:[i]
    for(const unit of units) {
      if(!live(unit.status))continue
      const stepId='itemId' in unit?unit.id:null
      const missing=Math.max(0,remaining(unit)-executionMinutes(s,i.id,now,stepId ?? undefined))
      if(!missing && (unit.estimatedMinutes || unit.remainingMinutes===0))continue
      const known=state.lastPlan?.unscheduled.find(u=>u.itemId===i.id && u.stepId===stepId && u.remainingMinutes===missing)
      const blocked=s.blocks.some(b=>b.itemId===i.id && b.stepId===stepId && b.status==='BLOCKED' && ms(b.endAt)>now)
      const due=[unit.deadlineAt,i.deadlineAt].some(v=>!!v && ms(v)<=now)
      const reason=blocked?'LOCK_CONFLICT':!unit.estimatedMinutes?'MISSING_DATA':due?'DEADLINE_PASSED':
        state.missed[i.id]>=2?'PAUSED':known?.reason ?? 'PENDING'
      rows.push({itemId:i.id,stepId,remainingMinutes:missing,reason})
    }
  }
  return rows
}

export function planningReason(state:State,i:Item,now:number):string {
  if(!live(i.status) || !['FLEXIBLE','PROJECT'].includes(i.kind))return ''
  if(i.pendingTime)return '时间待定，暂不占用课表空档。可以在自动规划中选择这项任务。'
  if(state.missed[i.id]>=2)return '已多次错过时段，核对进度后再安排剩余工作。'
  const s=state.schedule,zone=s.preferences.timezone
  const slots=s.blocks.filter(b=>b.itemId===i.id && occupied(b) && ms(b.endAt)>now).sort((a,b)=>ms(a.startAt)-ms(b.startAt))
  const active=slots.filter(b=>b.status==='ACTIVE')
  const steps=parts(s,i.id)
  const facts:string[]=[]
  const last=state.lastPlan
  const related=last?.operations.some(o=>{
    const id='block' in o?o.block.id:o.blockId
    const span='block' in o?o.block:'startAt' in o?o:undefined
    return !!span && active.some(b=>b.id===id && ms(b.startAt)===ms(span.startAt) && ms(b.endAt)===ms(span.endAt))
  })
  if(related && last?.replanMode==='ASSISTED')facts.push('AI 参与了本次任务排序')
  if(related && last?.replanMode==='DEVICE')facts.push('本次由设备按课表和作息安排')
  if(s.dependencies.some(e=>steps.some(x=>x.id===e.successorId)))facts.push('按步骤的前置关系安排')
  if(i.earliestStartAt)facts.push('最早从 '+dateTime(ms(i.earliestStartAt),zone)+' 开始')
  if(i.executionWindows?.length)facts.push('仅在 '+i.executionWindows.map(w=>windowLabel(w,zone).replace(/^限 /,'')).join('、')+' 安排')
  const locks=active.filter(b=>b.mobility==='LOCKED').length
  if(locks)facts.push('保留了 '+locks+' 个锁定时段')
  if(active.length) {
    const end=ms(active[active.length-1].endAt)
    facts.push('共 '+active.length+' 个时段，最后一段在 '+dateTime(end,zone)+' 结束'+
      (i.deadlineAt?(end<=ms(i.deadlineAt)?'，未超过截止时间':'，已超过截止时间'):''))
  }
  const missing=pendingWork(state,now,i.id)
  if(missing.length) {
    const left=missing.reduce((n,r)=>n+r.remainingMinutes,0)
    facts.push((left?'还有 '+duration(left)+' 待排，':'')+Array.from(new Set(missing.map(r=>reasonText(r.reason)))).join('、'))
  }
  return facts.length?facts.join('。')+'。':''
}
