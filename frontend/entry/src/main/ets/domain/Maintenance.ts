import type { PlanResult, PlanRequest, Snapshot } from './Contracts'
import type { Action, Work } from './State'
import { snapshot } from './State'
import { ms, live, MINUTE, DAY, occupied } from './Time'
import { applyPlan, brokenLocks, improvesExisting } from './Planner'
import { improve,solveChecked } from './Horizon'
import { expire } from './Lifecycle'
import { executionMinutes,remaining } from './Availability'
import type { Repository } from '../data/Repository'

export type Solver=(req:PlanRequest)=>Promise<PlanResult>
export type SyncReminders=()=>Promise<void>

function scope(s:Snapshot,events:Work[]):string[] {
  const all=s.items.filter(i=>live(i.status) && !i.pendingTime && ['FLEXIBLE','PROJECT'].includes(i.kind))
  const now=ms(s.now)
  const requested=new Set(events.flatMap(e=>e.affected))
  const prefs=events.some(x=>x.localApplied || x.reason==='PREFERENCE_CHANGED' || x.reason==='MANUAL')
  return all.filter(i=>prefs || requested.has(i.id) || executionMinutes(s,i.id,now)<remaining(i) ||
    (i.deadlineAt && ms(i.deadlineAt)-now<=DAY && ms(i.deadlineAt)>now &&
      s.blocks.some(b=>b.itemId===i.id && b.mobility==='MOVABLE' && ms(b.endAt)>ms(i.deadlineAt!))))
    .map(i=>i.id)
}

function cmd(id:string,s:Snapshot,at:number,type:string,reason:string,message:string):Action {
  return {id,base:s.revision,type,actor:'SYSTEM',at,reason,description:message,target:''}
}

export class Maintenance {
  private running?:Promise<void>
  private replay=false
  private db:Repository
  private online:Solver
  private local:Solver
  private sync:SyncReminders
  private clock:()=>number
  private uid:()=>string
  private notify:(message:string,id:string)=>void
  private closed=false
  private lastCheck=0
  constructor(db:Repository,online:Solver,local:Solver,sync:SyncReminders,uid:()=>string,
    notify:(message:string,id:string)=>void,clock:()=>number=Date.now) {
    this.db=db
    this.online=online
    this.local=local
    this.sync=sync
    this.uid=uid
    this.notify=notify
    this.clock=clock
  }

  stop():void {this.closed=true}
  drain(resume=false):Promise<void> {
    if (this.closed) return Promise.resolve()
    if (resume)this.lastCheck=0
    if (this.running) {
      this.replay=true
      return this.running
    }
    this.running=this.loop().finally(()=>{this.running=undefined})
    return this.running
  }

  private async loop():Promise<void> {
    do {
      this.replay=false
      const now=this.clock()
      const s=this.db.state.schedule
      const resume=!this.lastCheck
      const refresh=resume || now-this.lastCheck>=60000 || now<this.lastCheck
      if(refresh) {
        this.lastCheck=now
        if (s.blocks.some(b=>occupied(b) && b.mobility!=='IMMUTABLE' && ms(b.endAt)<=now)) {
          const a=cmd(this.uid(),s,now,'EXPIRE','EXPIRED','时段已结束，请核对剩余用时')
          await this.db.command(a,(state,action)=>{action.affected=expire(state,action.at)})
        }
        const blocked=new Set(brokenLocks(this.db.state,now))
        if(blocked.size) {
          const a=cmd(this.uid(),this.db.state.schedule,now,'REPLAN','ITEM_CHANGED','已保留需要核对的锁定时段')
          await this.db.command(a,state=>{
            for(const block of state.schedule.blocks)if(blocked.has(block.id))block.status='BLOCKED'
          })
        }
        await this.db.refreshReminders(now)
      }
      await this.reminders(refresh)
      const jobs=await this.db.claim('REPLAN',now,resume)
      if (jobs.length) {
        let fault=''
        try {
          const pending=await this.plan(jobs)
          if (pending) fault='LOCAL_APPLIED'
        } catch (_) {
          fault='PLAN_RETRY'
        }
        if(!this.closed) {
          await this.db.settle(jobs,fault,this.clock())
          await this.reminders(false)
        }
      }
    } while(this.replay && !this.closed)
  }

  private async reminders(force:boolean):Promise<void> {
    const tasks=await this.db.claim('REMINDER',this.clock())
    if (!tasks.length && !force) return
    try {
      await this.sync()
      await this.db.settle(tasks,'',this.clock())
    } catch (_) {
      await this.db.settle(tasks,'REMINDER_RETRY',this.clock())
    }
  }

  private async plan(events:Work[]):Promise<boolean> {
    for(let round=0;round<3 && !this.closed;round++) {
      const now=this.clock()
      const s=snapshot(this.db.state,now)
      const held=this.db.state.missed
      const ids=scope(s,events).filter(id=>!(held[id]>=2))
      if (!ids.length) return false
      const reason=events[events.length-1].reason
      const scoped:PlanRequest={requestId:this.uid(),baseRevision:s.revision,reason,snapshot:s,affectedItemIds:ids}
      const first=await solveChecked(scoped,this.online,this.local)
      const {request:req,result,fallback}=await improve(first,this.online,this.local,this.uid,
        ()=>!this.closed && this.db.state.schedule.revision===s.revision,Object.keys(held).filter(id=>held[id]>=2))
      if (this.closed) return false
      if (this.db.state.schedule.revision!==s.revision) continue
      if (events.every(job=>job.localApplied) && !improvesExisting(req,result))return fallback
      if (!result.operations.length && JSON.stringify(result.unscheduled)===
        JSON.stringify(this.db.state.lastPlan?.unscheduled ?? [])) return fallback
      const stamp=this.clock()
      const a=cmd(this.uid(),s,stamp,'REPLAN',reason,result.explanation)
      a.plan=result
      a.skipReplan=true
      try {
        const ok=await this.db.command(a,(state)=>applyPlan(state,req,result,stamp))
        if(ok && (result.operations.length || result.unscheduled.length)) this.notify(result.explanation,a.id)
        return fallback
      } catch (err) {
        if (this.db.state.schedule.revision===s.revision && Math.floor(stamp/MINUTE)===Math.floor(now/MINUTE)) throw err
      }
    }
    if(!this.closed)throw Error('日程正在更新，稍后重试')
    return false
  }
}
