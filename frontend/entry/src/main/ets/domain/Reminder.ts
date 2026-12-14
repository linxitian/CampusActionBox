import { calendar, live, ms, MINUTE, DAY, dateKey, at, hm } from './Time'
import type { Occurrence } from './Time'
import type { State, Reminder } from './State'

// A trigger in the past never becomes a new system notification. Its in-app history
// can still be read. Keep superseded system handles until the provider confirms cancellation.
export function reconcileDesired(state: State, now: number): void {
  const s = state.schedule
  const o = state.options
  const index = new Map(state.reminders.map(r => [r.key, r]))
  const fresh = new Set<string>()
  const items = new Map(s.items.filter(i => live(i.status)).map(i => [i.id,i]))
  const steps = new Map(s.steps.map(x=>[x.id,x]))
  function put(key: string,itemId: string,blockId: string | null,occurrence: string | null,
    purpose: string,at: number,title: string,message: string): void {
    const r = index.get(key)
    if (at <= now && (!r || r.at !== at || r.desired === 'CANCELLED')) return
    fresh.add(key)
    if (!r) {
      const entry: Reminder = { id:key,key,itemId,blockId,occurrence,purpose,at,desired:'SCHEDULED',
        actual:'PENDING',systemId:null,revision:1,readAt:null,title,message }
      state.reminders.push(entry)
      index.set(key,entry)
    } else if (r.at !== at || r.desired !== 'SCHEDULED' || r.title !== title || r.message !== message) {
      if(r.at<=now && r.at>=now-2*DAY && r.at!==at && (r.historical || r.desired==='SCHEDULED')) {
        const oldKey='history:'+r.key+':'+r.at
        if(!index.has(oldKey)) {
          const archived:Reminder={...r,id:oldKey,key:oldKey,systemId:null,desired:'CANCELLED',historical:true}
          state.reminders.push(archived)
          index.set(oldKey,archived)
        }
      }
      delete r.historical
      r.at=at
      r.title=title
      r.message=message
      r.desired='SCHEDULED'
      r.actual='PENDING'
      r.readAt=null
      r.revision++
    }
  }
  for (const b of calendar(s, now, now + 30*DAY)) {
    const i=items.get(b.itemId)
    if (!i || b.status === 'BLOCKED') continue
    const course=b.source==='COURSE'
    const lead=i.reminderMinutes ?? (course ? o.courseLead : i.kind==='FIXED' ? o.fixedLead : o.taskLead)
    if (lead<0) continue
    const place=course?(b as Occurrence).place ?? i.location:i.location
    const step=b.stepId ? steps.get(b.stepId) : undefined
    put('start:'+b.id,i.id,course ? null : b.id,course ? b.id : null,course?'COURSE':step?'STEP':'START',
      ms(b.startAt)-lead*MINUTE,step?.title ?? i.title,'即将开始' + (place ? ' · ' + place : ''))
  }
  for (const i of items.values()) {
    if (i.reminderMinutes === -1) continue
    if (i.pendingTime) {
      const h=i.pendingTime
      // A known start is sufficient for an explicitly requested start reminder.
      if(h.localDate && h.startMinute!==null && i.reminderMinutes!=null) {
        const start=at(h.localDate,h.startMinute,s.preferences.timezone)
        put('point:'+i.id,i.id,null,null,'START',start-i.reminderMinutes*MINUTE,
          i.title,hm(h.startMinute)+' 开始'+(i.location?' · '+i.location:''))
      }
      continue
    }
    const lead=i.reminderMinutes ?? o.dueLead
    if (i.deadlineAt && lead >= 0) {
      put('due:'+i.id,i.id,null,null,'DEADLINE',ms(i.deadlineAt)-lead*MINUTE,i.title,'即将截止')
      if (o.overdue && lead !== 0) put('late:'+i.id,i.id,null,null,'DEADLINE',ms(i.deadlineAt),i.title,'已到截止时间')
    }
    for (const x of s.steps.filter(t => t.itemId===i.id && live(t.status))) {
      if (x.deadlineAt && x.deadlineAt !== i.deadlineAt && lead >= 0) {
        put('stepdue:'+x.id,i.id,null,null,'STEP',ms(x.deadlineAt)-lead*MINUTE,x.title,'步骤即将截止')
      }
    }
  }
  const keptBlocks=new Set(s.blocks.map(b=>b.id))
  for (const r of state.reminders) {
    // On undo, the interval may disappear entirely. Keep a cancellation
    // handle, but do not re-insert a foreign key to the removed interval.
    if(r.blockId && !keptBlocks.has(r.blockId))r.blockId=null
    if (fresh.has(r.key) || r.desired==='CANCELLED') continue
    if(r.at<=now && r.at>=now-2*DAY)r.historical=true
    r.desired='CANCELLED'
    r.actual = r.systemId === null ? 'CANCELLED' : 'PENDING'
    r.revision++
  }
  state.reminders = state.reminders.filter(r => r.systemId !== null || r.desired !== 'CANCELLED' ||
    (r.historical ? r.at>=now-2*DAY : dateKey(now - 30 * DAY,s.preferences.timezone) <= dateKey(r.at,s.preferences.timezone)))
}
