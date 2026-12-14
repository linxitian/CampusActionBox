import { nonempty, readRecord } from '../domain/SavedDrafts'
import { prepareRestore, unpack } from '../domain/Backup'
import { copy, emptyState, usageFor } from '../domain/State'
import type { Action, Change, DraftRecord, Reminder, State, Work } from '../domain/State'
import type { Block } from '../domain/Contracts'
import { checkManualSlot, brokenLocks } from '../domain/Planner'
import { assertDomain, protectCalendar, requireRule } from '../domain/Rules'
import { reconcileDesired } from '../domain/Reminder'
import { compensate, delta, equal, fixedBefore, normalizeUpdates } from '../domain/Changes'
import { iso, live, DAY } from '../domain/Time'
import { latestPlan, loadState, persist, revision } from './Storage'
import type { Driver, Row } from './Storage'

function change(row:Row):Change {
  return { id:String(row.id),type:String(row.command_type),actor:String(row.actor),at:Number(row.created_at),
    before:String(row.before_json), after:String(row.after_json),revision:Number(row.data_revision),
    undoneBy:row.undone_by ? String(row.undone_by) : null }
}

export type Mutation = (state:State, action:Action) => void
export type Subscriber = (state:State) => void
export type Repair = (before:State, state:State, action:Action) => void

export class Repository {
  state: State = emptyState()
  private tail: Promise<void> = Promise.resolve()
  private db: Driver
  private notify: Subscriber
  private repair?: Repair

  constructor(db: Driver, publish: Subscriber, repair?: Repair) {
    this.db=db
    this.notify=publish
    this.repair=repair
  }

  private serial<T>(work:()=>Promise<T>):Promise<T> {
    const run=this.tail.then(work)
    this.tail=run.then(()=>{},()=>{})
    return run
  }

  start(now=Date.now()):Promise<State> {
    return this.serial(async()=>{
      this.state=await loadState(this.db,now)
      this.state.schedule.dailyUsage=usageFor(this.state,now)
      assertDomain(this.state.schedule)
      this.notify(this.state)
      return this.state
    })
  }

  command(action:Action,mutate:Mutation):Promise<boolean> {
    return this.serial(async()=>{
      const old=this.state
      let committed:State | undefined
      await this.db.transact(async tx=>{
        if ((await tx.rows('SELECT id FROM change_logs WHERE operation_id=?',[action.id])).length) return
        requireRule(action.base===old.schedule.revision && action.base===await revision(tx),
          '日程已更新，请核对最新版本')
        if (action.draftId) {
          const d=(await tx.rows('SELECT draft_revision,status,draft_json,base_revision FROM import_drafts WHERE id=?',[action.draftId]))[0]
          requireRule(d && d.status==='READY' && Number(d.draft_revision)===action.draftVersion &&
            Number(d.base_revision)===action.base,'预览已更新，请重新核对')
          action.approvedDraft=JSON.parse(String(d.draft_json)) as DraftRecord
        }
        const state=copy(old)
        mutate(state,action)
        if (action.type==='EDIT' || action.type==='ACK_PROGRESS') delete state.missed[action.target]
        if (action.type==='PLACE' || action.type==='MOVE') {
          const slot=state.schedule.blocks.find(b=>b.id===action.target)
          if (slot) delete state.missed[slot.itemId]
        }
        if (action.type==='MANUAL_PLAN') {
          const focus=action.approvedDraft?.draft?.planItemId
          if(focus)delete state.missed[focus]
          else state.missed={}
        }
        if (action.type==='IMPORT' && action.plan) {
          for (const op of action.plan.operations) {
            const b='block' in op?op.block:'startAt' in op?state.schedule.blocks.find(v=>v.id===op.blockId):undefined
            if(b)delete state.missed[b.itemId]
          }
        }
        if (equal(state,old) && !action.draftId && !action.plan) return
        state.schedule.dailyUsage=usageFor(state,action.at)
        state.schedule.now=iso(action.at)
        state.schedule.horizonEnd=iso(action.at+7*DAY)
        if (['MOVE','PLACE','LOCK'].includes(action.type)) {
          const slot=state.schedule.blocks.find(b=>b.id===action.target)
          if (slot && slot.mobility!=='IMMUTABLE' && (action.type!=='LOCK' || slot.mobility==='LOCKED')) {
            requireRule(slot.status==='ACTIVE','此时间与已有安排冲突')
            checkManualSlot(state.schedule,slot,action.at)
          }
        }
        const moved=protectCalendar(state,action.at)
        if (action.type==='MOVE' || action.type==='PLACE') {
          const changed=state.schedule.blocks.filter(b=>!equal(b,old.schedule.blocks.find(o=>o.id===b.id)))
          requireRule(!changed.some(b=>b.status==='INVALIDATED' &&
            (!old.schedule.blocks.some(o=>o.id===b.id) || b.id===action.target ||
              old.schedule.blocks.some(o=>o.id===b.id && (o.startAt!==b.startAt || o.endAt!==b.endAt)))),
            '所选时段已有安排，请换个时间')
        }
        if (moved.length) action.affected=Array.from(new Set((action.affected ?? []).concat(moved)))
        if (this.repair) this.repair(old,state,action)
        const blocked=new Set(brokenLocks(state,action.at))
        for(const b of state.schedule.blocks)if(blocked.has(b.id)) {
          b.status='BLOCKED'
          action.affected=Array.from(new Set([...(action.affected ?? []),b.itemId]))
        }
        normalizeUpdates(old,state)
        assertDomain(state.schedule)
        reconcileDesired(state,action.at)
        state.schedule.revision=old.schedule.revision+1
        if (action.plan) state.lastPlan=action.plan
        const before=JSON.stringify(delta(old,state,action))
        const after=JSON.stringify(delta(state,old,action))
        await persist(tx,old,state,action.at)
        await tx.run('INSERT INTO change_logs(id,operation_id,command_type,actor,before_json,after_json,data_revision,created_at) VALUES(?,?,?,?,?,?,?,?)',
          [action.id,action.id,action.type,action.actor,before,after,state.schedule.revision,action.at])
        if (action.undoId) {
          await tx.run('UPDATE change_logs SET undone_by=? WHERE id=? AND undone_by IS NULL',[action.id,action.undoId])
          state.lastPlan=await latestPlan(tx)
        }
        if (action.plan) {
          await tx.run("INSERT INTO plan_runs(id,request_id,base_revision,applied_revision,reason,solver_status,state,result_json,created_at) VALUES(?,?,?,?,?,?,'APPLIED',?,?)",
            [action.id,action.plan.requestId,action.base,state.schedule.revision,action.reason,action.plan.solverStatus,
              JSON.stringify(action.plan),action.at])
        }
        if (action.draftId) {
          await tx.run("UPDATE import_drafts SET status='CONFIRMED',draft_json='{}',updated_at=? WHERE id=?",
            [action.at,action.draftId])
        }
        const pending=['REMINDER']
        if (!action.skipReplan && !action.plan && state.schedule.items.some(i=>
          ['FLEXIBLE','PROJECT'].includes(i.kind) && live(i.status) && !i.pendingTime)) pending.push('REPLAN')
        for (const type of pending) {
          const id=action.id+':'+type
          await tx.run('INSERT INTO outbox_events(id,dedupe_key,event_type,aggregate_id,payload_json,data_revision,next_retry_at,created_at) VALUES(?,?,?,?,?,?,?,?)',
            [id,id,type,action.target,JSON.stringify({reason:action.reason,affected:action.affected ?? []}),
              state.schedule.revision,action.at,action.at])
        }
        committed=state
      })
      if (!committed) return false
      this.state=committed
      this.notify(committed)
      return true
    })
  }

  async changes(limit=100):Promise<Change[]> {
    return (await this.db.rows('SELECT * FROM change_logs ORDER BY data_revision DESC LIMIT ?',[limit])).map(change)
  }

  async findChange(id:string):Promise<Change> {
    const row=(await this.db.rows('SELECT * FROM change_logs WHERE id=?',[id]))[0]
    requireRule(row,'找不到这次变更')
    return change(row)
  }

  async priorFixed(operationId:string,itemId:string):Promise<Block | undefined> {
    const id=operationId.replace(/:item$/,'')
    const row=(await this.db.rows('SELECT * FROM change_logs WHERE id=?',[id]))[0]
    return row ? fixedBefore(change(row),itemId) : undefined
  }

  async undo(action:Action,id:string):Promise<boolean> {
    const record=await this.findChange(id)
    action.undoId=id
    return this.command(action,(state,a)=>compensate(state,record,a))
  }

  async drafts():Promise<DraftRecord[]> {
    const rows=await this.db.rows("SELECT draft_json FROM import_drafts WHERE status IN ('PENDING','READY','FAILED') ORDER BY updated_at DESC,rowid DESC")
    return rows.map(r=>readRecord(String(r.draft_json))).filter(nonempty)
  }

  async getDraft(id:string):Promise<DraftRecord|undefined> {
    const row=(await this.db.rows("SELECT draft_json FROM import_drafts WHERE id=? AND status IN ('PENDING','READY','FAILED')",[id]))[0]
    return row?readRecord(String(row.draft_json)):undefined
  }

  saveDraft(input:DraftRecord,previousVersion:number):Promise<void> {
    const d=copy(input)
    return this.serial(async()=>{
      await this.db.transact(async tx=>{
        const row=(await tx.rows('SELECT draft_revision,status FROM import_drafts WHERE id=?',[d.id]))[0]
        requireRule((!row && previousVersion===0) || (row && row.status!=='CONFIRMED' && row.status!=='CANCELLED' &&
          Number(row.draft_revision)===previousVersion),'草稿已在其他操作中更新')
        requireRule(d.version===previousVersion+1,'草稿版本无效')
        const json=d.status==='CANCELLED'?'{}':JSON.stringify(d)
        requireRule(json.length<550000,'草稿过大，请减少一次导入的内容')
        await tx.run('INSERT INTO import_drafts(id,base_revision,draft_revision,status,draft_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?) '+
          'ON CONFLICT(id) DO UPDATE SET base_revision=excluded.base_revision,draft_revision=excluded.draft_revision,status=excluded.status,draft_json=excluded.draft_json,updated_at=excluded.updated_at',
          [d.id,d.draft?.baseRevision ?? this.state.schedule.revision,d.version,d.status,json,d.createdAt,d.updatedAt])
      })
    })
  }

  claim(type:string,now:number,resume=false):Promise<Work[]> {
    return this.serial(async()=>{
      const jobs:Work[]=[]
      await this.db.transact(async tx=>{
        const resumeOffline=resume && type==='REPLAN'?
          " OR (status IN ('PENDING','FAILED') AND last_error_code IN ('LOCAL_APPLIED','OFFLINE'))":''
        const rows=await tx.rows("SELECT * FROM outbox_events WHERE event_type=? AND ((status='PENDING' AND next_retry_at<=?) OR (status='PROCESSING' AND lease_until<=?)"+
          resumeOffline+") ORDER BY data_revision LIMIT 128",[type,now,now])
        for (const row of rows) {
          const payload=JSON.parse(String(row.payload_json)) as {reason:string;affected:string[]}
          jobs.push({id:String(row.id),type,revision:Number(row.data_revision),
            localApplied:['LOCAL_APPLIED','OFFLINE'].includes(String(row.last_error_code)),
            retry:Number(row.retry_count),lease:now+120000,reason:payload.reason,affected:payload.affected})
        }
        if (jobs.length) {
          await tx.run("UPDATE outbox_events SET status='PROCESSING',lease_until=? WHERE id IN ("+
            jobs.map(()=>'?').join(',')+')',[now+120000,...jobs.map(j=>j.id)])
        }
      })
      return jobs
    })
  }

  settle(jobs:Work[],error:string,now:number):Promise<void> {
    if (!jobs.length) return Promise.resolve()
    return this.serial(async()=>{
      await this.db.transact(async tx=>{
        for (const j of jobs) {
          const waiting=error==='LOCAL_APPLIED'
          const retry=waiting?0:error?j.retry+1:j.retry
          const status=!error?'DONE':!waiting && error!=='OFFLINE' && retry>=5?'FAILED':'PENDING'
          const delay=waiting?60000:Math.min(300000,2000*2**retry)
          await tx.run("UPDATE outbox_events SET status=?,lease_until=NULL,retry_count=?,next_retry_at=?,last_error_code=? WHERE id=? AND status='PROCESSING' AND retry_count=? AND lease_until=?",
            [status,retry,now+delay,error || null,j.id,j.retry,j.lease])
        }
      })
    })
  }

  updateLocal(mutate:(state:State)=>void,now:number):Promise<void> {
    return this.serial(async()=>{
      const state=copy(this.state)
      mutate(state)
      requireRule(equal(state.schedule,this.state.schedule) && equal(state.completions,this.state.completions),
        '会影响日程的修改必须走正式事务')
      reconcileDesired(state,now)
      await this.db.transact(async tx=>{
        requireRule(await revision(tx)===state.schedule.revision,'数据已变化，请重试')
        await persist(tx,this.state,state,now)
        const id='local:'+now
        await tx.run("INSERT OR IGNORE INTO outbox_events(id,dedupe_key,event_type,aggregate_id,payload_json,data_revision,next_retry_at,created_at) VALUES(?,?,'REMINDER','','{}',?,?,?)",
          [id,id,state.schedule.revision,now,now])
      })
      this.state=state
      this.notify(state)
    })
  }

  async cleanCache():Promise<void> {
    return this.serial(async()=>{
      await this.db.transact(async tx=>{
        await tx.run("DELETE FROM import_drafts WHERE status IN ('CANCELLED','CONFIRMED')")
        await tx.run("DELETE FROM outbox_events WHERE status='DONE'")
      })
    })
  }

  // Only a confirmed user action may replace this database. Keep the revision monotone
  // across restores so a late plan response can never target a new set of records.
  replace(raw:string|null,base:number,now:number,cancelReminders:()=>Promise<void>):Promise<void> {
    return this.serial(async()=>{
      requireRule(this.state.schedule.revision===base && base===await revision(this.db),'日程已变化，请重新核对')
      const zone=this.state.schedule.preferences.timezone
      const parsed=raw===null?emptyState(now,zone):unpack(raw,now,zone)
      const state=prepareRestore(parsed,base,now)
      state.schedule.dailyUsage=usageFor(state,now)
      const previous=emptyState(now,zone)
      previous.schedule.revision=base
      const id='replace:'+state.schedule.revision+':'+now
      const info:Action={id,type:raw===null?'RESET':'RESTORE',actor:'USER',at:now,base,reason:'PREFERENCE_CHANGED',
        description:'恢复本地数据',target:''}
      if (this.repair) this.repair(previous,state,info)
      assertDomain(state.schedule)
      reconcileDesired(state,now)
      try {await cancelReminders()} catch (_) {throw Error('无法确认旧系统提醒已取消，原数据仍保留')}
      await this.db.transact(async tx=>{
        requireRule(await revision(tx)===base,'日程已变化，未替换数据')
        for (const table of ['outbox_events','change_logs','import_drafts','reminders','completion_events',
          'schedule_blocks','step_dependencies','task_steps','course_exceptions','course_rule_weeks','course_rules',
          'items','import_sources','periods','semesters','availability_rules','user_preferences','plan_runs']) {
          await tx.run('DELETE FROM '+table)
        }
        await persist(tx,previous,state,now,true)
        if (raw!==null) for (const type of ['REMINDER','REPLAN']) {
          await tx.run('INSERT INTO outbox_events(id,dedupe_key,event_type,aggregate_id,payload_json,data_revision,next_retry_at,created_at) VALUES(?,?,?,?,?,?,?,?)',
            [id+type,id+type,type,'',JSON.stringify({reason:info.reason,affected:[]}),state.schedule.revision,now,now])
        }
      })
      this.state=state
      this.notify(state)
    })
  }

  // External reminder operations are reconciled without advancing the planning revision.
  refreshReminders(now:number,mutate?:(rows:Reminder[])=>void):Promise<void> {
    return this.serial(async()=>{
      const state=copy(this.state)
      reconcileDesired(state,now)
      if (mutate) mutate(state.reminders)
      if (equal(state.reminders,this.state.reminders)) return
      await this.db.transact(async tx=>{
        requireRule(await revision(tx)===state.schedule.revision,'提醒数据已过期')
        await persist(tx,this.state,state,now)
      })
      this.state=state
      this.notify(state)
    })
  }
}
