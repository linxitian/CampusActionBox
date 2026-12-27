import type { State, Change, DraftRecord } from './State'
import { live, ms, DAY, calendar, hm, minuteOf } from './Time'
import { parseDelta } from './Changes'
import { pendingItems, guidanceFor } from './Pending'
import { pendingWork } from './PlanView'
import { reasonText } from './Views'

export interface Notice {
  id:string
  title:string
  detail:string
  at:number
  priority:boolean
  read:boolean
  dest:string
  target:string
  slot:string
}

export function inbox(state:State,drafts:DraftRecord[],changes:Change[],now:number):Notice[] {
  const items=new Map(state.schedule.items.map(i=>[i.id,i]))
  const out:Notice[]=[]
  const blocks=new Map(calendar(state.schedule,now-2*DAY,now+31*DAY).map(b=>[b.id,b]))
  const read=new Set(state.options.readIds ?? [])
  const put=(id:string,title:string,detail:string,at:number,high:boolean,dest:string,target='',slot='',seen=false):void=>{
    out.push({id,title,detail,at,priority:high,read:read.has(id)||seen,dest,target,slot})
  }
  for(const r of state.reminders) {
    if((r.desired==='CANCELLED' && !r.historical) || r.at<now-2*DAY || state.deleted[r.itemId])continue
    const i=items.get(r.itemId)
    if(!i || !live(i.status) && !(r.historical && i.status==='COMPLETED'))continue
    const block=blocks.get(r.blockId ?? r.occurrence ?? '')
    const time=block ? hm(minuteOf(ms(block.startAt),state.schedule.preferences.timezone))+' 开始' : ''
    const message=block?r.message.replace('即将开始',time):r.message
    put('r:'+r.id+':'+r.revision,r.title,message,r.at,r.purpose==='DEADLINE',
      'detail',i.id,r.blockId ?? r.occurrence ?? '',r.readAt!==null)
  }
  for(const i of pendingItems(state.schedule,state.options.hiddenPending)) {
    const guide=guidanceFor(state.schedule,i)
    const stamp=state.sources.find(v=>v.id===state.sourceIds[i.id])?.time ?? ms(state.schedule.now)
    put('pending:'+i.id+':'+i.revision,i.title,'信息待定 · '+guide.missing,Math.min(stamp,now),false,'detail',i.id)
  }
  const checks=new Map<string,Change>()
  for (const c of changes) {
    if(c.type!=='EXPIRE' || c.undoneBy)continue
    for (const b of parseDelta(c.after).blocks) {
      if (b.status!=='INVALIDATED' || ms(b.endAt)>now)continue
      if (b.stepId && !state.schedule.steps.some(t=>t.id===b.stepId && live(t.status)))continue
      const prior=checks.get(b.itemId)
      if (!prior || prior.revision<c.revision)checks.set(b.itemId,c)
    }
  }
  for(const i of state.schedule.items) {
    if (live(i.status) && state.missed[i.id]) {
      const last=checks.get(i.id)
      put('review:'+i.id+':'+(last?.id ?? i.revision),i.title,
        state.missed[i.id]>=2?'多次错过计划，请核对剩余用时后继续排程':'上一时段已结束，请核对剩余用时',
        last?.at ?? ms(state.schedule.now),true,'detail',i.id)
    }
    if(!live(i.status) || i.pendingTime || !i.deadlineAt || ms(i.deadlineAt)>now) continue
    if(state.options.overdue && !state.reminders.some(r=>r.key==='late:'+i.id && r.desired==='SCHEDULED' && r.at>=now-2*DAY))
      put('late:'+i.id+':'+i.deadlineAt,i.title,'截止时间已过，请更新进度或截止日期',ms(i.deadlineAt),true,'detail',i.id)
  }
  for (const b of state.schedule.blocks.filter(b=>b.status==='BLOCKED')) {
    put('lock:'+b.id+':'+b.revision,items.get(b.itemId)?.title ?? '锁定时段','请核对锁定时间与截止时间、其他安排或前置步骤的冲突',
        ms(b.startAt),true,'detail',b.itemId,b.id)
  }
  for (const d of drafts) {
    if (d.status!=='FAILED' && !d.draft?.ambiguities.some(a=>a.blocking)) continue
    put('draft:'+d.id+':'+d.version,d.status==='FAILED'?'导入没有完成':'预览需要补充信息',
        d.draft?.ambiguities.find(q=>q.blocking)?.message ?? '原始输入已保留，点此重试',d.updatedAt,true,'draft',d.id)
  }
  const last=state.lastPlan
  if (last?.unscheduled.length) {
    const run=changes.find(c=>!c.undoneBy && c.revision===last.baseRevision+1)
    const pending=pendingWork(state,now)
    for(const u of last.unscheduled) {
      const i=items.get(u.itemId)
      const current=pending.find(r=>r.itemId===u.itemId && r.stepId===u.stepId)
      if(!i || !current || current.reason==='LOCK_CONFLICT' || current.reason==='PAUSED')continue
      const text=current.remainingMinutes?' · '+current.remainingMinutes+' 分钟待排':''
      put('plan:'+last.requestId+':'+(u.stepId ?? i.id),i.title,reasonText(current.reason)+text,
          run?.at ?? ms(state.schedule.now),true,'plan',i.id)
    }
  }
  for (const c of changes) {
    if (c.type==='REPLAN' && state.options.notifyChanges && !c.undoneBy) {
      put('change:'+c.id,'已调整执行时段',parseDelta(c.after).description,c.at,false,'changes',c.id)
    }
  }
  const latestAt=changes[0]?.at ?? Math.min(now,ms(state.schedule.now))
  const seenMessages=new Set<string>()
  for (const raw of state.messages) {
    const text=raw.trim()
    if (!text || text==='有执行时段已结束，请核对剩余用时' || seenMessages.has(text)) continue
    seenMessages.add(text)
    const important=text.includes('前置进度') || text.includes('核对')
    put('msg:'+text,important?'进度提示':'导入提示',text,Math.min(now,latestAt),important,'changes')
  }
  return out.sort((a,b)=> {
    const urgent=(x:Notice):boolean=>x.priority && !x.read && (x.id.startsWith('lock:') || x.at<=now)
    const section=(x:Notice):number=>urgent(x)?0:x.at>=now?1:2
    return section(a)-section(b) || (a.at>=now?a.at-b.at:b.at-a.at)
  })
}

export function hasUnreadAlert(notices:Notice[],now:number):boolean {
  return notices.some(n=>!n.read && (n.id.startsWith('lock:') || n.at<=now))
}
