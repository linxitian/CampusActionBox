import type { State, Options, Reminder, Completion, Source } from '../domain/State'
import { emptyState, copy } from '../domain/State'
import type { SessionPolicy, Preferences, Step, Item, Block, CourseRule, Semester, PlanResult } from '../domain/Contracts'
import { ms, iso } from '../domain/Time'
import { requireRule } from '../domain/Rules'

export type Value = string | number | null
export type Row = Record<string, Value>
export interface Connection {
  rows(sql: string, args?: Value[]): Promise<Row[]>
  run(sql: string, args?: Value[]): Promise<void>
}

export interface Driver extends Connection {
  transact(work: (tx: Connection) => Promise<void>): Promise<void>
}

export const stamp = (text: string | null | undefined): number | null => text ? ms(text) : null
const str = (v: Value): string => String(v ?? '')
const maybe = (v: Value): string | null => v == null ? null : String(v)
const nullable = (v: Value): number | null => v == null ? null : Number(v)
const date = (v: Value): string | null => v == null ? null : iso(Number(v))
const bool = (v: boolean): number => v ? 1 : 0

export async function latestPlan(db:Connection):Promise<PlanResult|null> {
  const history=await db.rows("SELECT p.result_json FROM plan_runs p LEFT JOIN change_logs c ON p.id=c.id "+
    "WHERE p.state='APPLIED' AND c.undone_by IS NULL ORDER BY p.applied_revision DESC LIMIT 1")
  return history.length?JSON.parse(str(history[0].result_json)) as PlanResult:null
}

function session(row: Row): SessionPolicy {
  return {splittable:!!row.splittable, minMinutes:Number(row.min_session_minutes),
    preferredMinutes:Number(row.preferred_session_minutes), maxMinutes:Number(row.max_session_minutes)}
}

function unit(i: Item | Step): Row {
  return { id:i.id, title:i.title, description:i.description, status:i.status, deadline_at:stamp(i.deadlineAt),
    estimated_minutes:i.estimatedMinutes, remaining_minutes:i.remainingMinutes, revision:i.revision,
    splittable:bool(i.sessionPolicy.splittable), min_session_minutes:i.sessionPolicy.minMinutes,
    preferred_session_minutes:i.sessionPolicy.preferredMinutes, max_session_minutes:i.sessionPolicy.maxMinutes,
    earliest_start_at:stamp(i.earliestStartAt), execution_windows_json:JSON.stringify(i.executionWindows ?? []) }
}

export async function revision(db: Connection): Promise<number> {
  const row = (await db.rows("SELECT value FROM app_metadata WHERE key='planning_revision'"))[0]
  requireRule(row && Number.isInteger(Number(row.value)), '无法读取数据库版本')
  return Number(row.value)
}

// Reconstruct projections from normalized rows only. No persisted mirror of the business state.
export async function loadState(db: Connection, now: number): Promise<State> {
  const state = emptyState(now)
  const s = state.schedule
  const first = await revision(db)
  s.revision = first
  const prefs = (await db.rows('SELECT * FROM user_preferences WHERE id=1'))[0]
  if (prefs) {
    const settings = JSON.parse(str(prefs.settings_json)) as { prefs: Preferences; options: Options }
    s.preferences = settings.prefs
    state.options = settings.options
    s.preferences.timezone = str(prefs.timezone)
    s.preferences.rules = (await db.rows('SELECT * FROM availability_rules ORDER BY id')).map(r => ({
      weekday:nullable(r.weekday), localDate:maybe(r.local_date), startMinute:Number(r.start_minute),
      endMinute:Number(r.end_minute), kind:str(r.rule_kind), weight:Number(r.weight ?? 100), reason:str(r.reason)
    }))
  }
  const notes = (await db.rows("SELECT value FROM app_metadata WHERE key='messages'"))[0]
  if (notes) state.messages = JSON.parse(str(notes.value))
  const progress=(await db.rows("SELECT value FROM app_metadata WHERE key='missed'"))[0]
  if (progress) state.missed=JSON.parse(str(progress.value))
  const threads=(await db.rows("SELECT value FROM app_metadata WHERE key='ai_threads'"))[0]
  if(threads)state.threads=JSON.parse(str(threads.value))
  const hints=(await db.rows("SELECT value FROM app_metadata WHERE key='pending_calendars'"))[0]
  if (hints) s.pendingCalendars=JSON.parse(str(hints.value))
  const periods = await db.rows('SELECT * FROM periods ORDER BY period_no')
  s.semesters = (await db.rows('SELECT * FROM semesters ORDER BY rowid')).map((t): Semester => ({
    id:str(t.id), name:str(t.name), week1Monday:str(t.week1_monday), timezone:str(t.timezone), weekCount:Number(t.week_count),
    periods:periods.filter(p => p.semester_id === t.id).map(p => ({
      periodNo:Number(p.period_no),startMinute:Number(p.start_minute),endMinute:Number(p.end_minute)
    }))
  }))
  state.sources = (await db.rows('SELECT * FROM import_sources WHERE deleted_at IS NULL')).map((r): Source => ({
    id:str(r.id), hash:str(r.content_hash), kind:str(r.source_kind), text:str(r.original_text),
    images:JSON.parse(str(r.local_asset_refs_json)), referenceAt:nullable(r.reference_at), time:Number(r.created_at)
  }))
  s.items = (await db.rows('SELECT * FROM items ORDER BY rowid')).map((r): Item => {
    if (r.source_id) state.sourceIds[str(r.id)] = str(r.source_id)
    if (r.deleted_at != null) state.deleted[str(r.id)] = Number(r.deleted_at)
    const item:Item={
      id:str(r.id),kind:str(r.kind),title:str(r.title),description:str(r.description),status:str(r.status),
      location:maybe(r.location),relatedCourseId:maybe(r.related_course_id),deadlineAt:date(r.deadline_at),
      estimatedMinutes:nullable(r.estimated_minutes),remainingMinutes:nullable(r.remaining_minutes),
      priority:Number(r.priority),prioritySource:str(r.priority_source),sessionPolicy:session(r),revision:Number(r.revision),
      earliestStartAt:date(r.earliest_start_at),executionWindows:JSON.parse(str(r.execution_windows_json)),
      reminderMinutes:nullable(r.reminder_minutes),importance:Number(r.importance)
    }
    if (r.pending_courses_json) item.pendingCourses=JSON.parse(str(r.pending_courses_json))
    if (r.pending_time_json) item.pendingTime=JSON.parse(str(r.pending_time_json))
    return item
  })
  s.steps = (await db.rows('SELECT * FROM task_steps ORDER BY ordinal,rowid')).map((r): Step => ({
    id:str(r.id), itemId:str(r.item_id), title:str(r.title), description:str(r.description),
    estimatedMinutes:Number(r.estimated_minutes), remainingMinutes:Number(r.remaining_minutes),
    status:str(r.status), deadlineAt:date(r.deadline_at), sessionPolicy:session(r), revision:Number(r.revision),
    earliestStartAt:date(r.earliest_start_at), executionWindows:JSON.parse(str(r.execution_windows_json))
  }))
  // Legacy undo/history operations could leave links to inactive steps.
  const cancelled=new Set(s.steps.filter(x=>x.status==='CANCELLED').map(x=>x.id))
  s.dependencies = (await db.rows('SELECT * FROM step_dependencies ORDER BY rowid')).map(r => ({
    predecessorId:str(r.predecessor_id),successorId:str(r.successor_id)
  })).filter(d=>!cancelled.has(d.predecessorId) && !cancelled.has(d.successorId))
  const weeks = await db.rows('SELECT * FROM course_rule_weeks ORDER BY week_no')
  s.courseRules = (await db.rows('SELECT * FROM course_rules ORDER BY rowid')).map((r): CourseRule => ({
    id:str(r.id),itemId:str(r.item_id),semesterId:str(r.semester_id),weekday:Number(r.weekday),
    startPeriod:Number(r.start_period),endPeriod:Number(r.end_period),
    weeks:weeks.filter(w => w.rule_id === r.id).map(w => Number(w.week_no)),
    teacher:maybe(r.teacher),location:maybe(r.location),revision:Number(r.revision)
  }))
  s.courseExceptions = (await db.rows('SELECT * FROM course_exceptions ORDER BY rowid')).map(r => ({
    id:str(r.id),ruleId:str(r.rule_id),originalLocalDate:str(r.original_local_date),action:str(r.action),
    startAt:date(r.start_at),endAt:date(r.end_at),location:maybe(r.location),revision:Number(r.revision)
  }))
  s.blocks = (await db.rows('SELECT * FROM schedule_blocks ORDER BY rowid')).map((r): Block => ({
    id:str(r.id),itemId:str(r.item_id),stepId:maybe(r.step_id),startAt:iso(Number(r.start_at)),
    endAt:iso(Number(r.end_at)),mobility:str(r.mobility),source:str(r.source),status:str(r.status),revision:Number(r.revision)
  }))
  state.completions = (await db.rows('SELECT * FROM completion_events ORDER BY rowid')).map((r): Completion => ({
    id:str(r.id),operationId:str(r.operation_id),itemId:str(r.item_id),stepId:maybe(r.step_id),
    completedAt:Number(r.completed_at),revokedAt:nullable(r.revoked_at),actualMinutes:nullable(r.actual_minutes),originalEndAt:nullable(r.original_end_at)
  }))
  state.reminders = (await db.rows('SELECT * FROM reminders ORDER BY rowid')).map((r): Reminder => {
    const content = JSON.parse(str(r.payload_json)) as {title:string;message:string;historical?:boolean}
    const reminder:Reminder={id:str(r.id),key:str(r.logical_key),itemId:str(r.item_id),blockId:maybe(r.block_id),
      occurrence:maybe(r.occurrence_id),purpose:str(r.purpose),at:Number(r.trigger_at),
      desired:str(r.desired_state),actual:str(r.actual_state),systemId:nullable(r.system_reminder_id),
      revision:Number(r.revision),readAt:nullable(r.read_at),title:content.title ?? '',message:content.message ?? ''}
    if(content.historical)reminder.historical=true
    return reminder
  })
  state.lastPlan=await latestPlan(db)
  requireRule(await revision(db) === first, '读取期间数据已变化，请重试')
  return state
}

interface Table {
  name: string
  pk: string[]
  rows: Map<string,Row>
  created: boolean
  updated: boolean
}

function table(name:string, entries:Row[], pk = ['id'], created=false, updated=false): Table {
  const rows = new Map<string,Row>()
  for (const row of entries) {
    const key = JSON.stringify(pk.map(k => row[k]))
    requireRule(!rows.has(key), '数据重复，未保存')
    rows.set(key,row)
  }
  return {name,pk,rows,created,updated}
}

function project(state: State): Table[] {
  const s = state.schedule
  const prefs = copy(s.preferences)
  prefs.rules = []
  const done = new Map(state.completions.filter(e => !e.revokedAt).map(e =>
    [(e.stepId ? 'step:' : 'item:') + (e.stepId ?? e.itemId),e.completedAt]))
  const parents = new Map(s.steps.map(st => [st.id,st.itemId]))
  const sorted = s.items.slice().sort((a,b) => Number(!!a.relatedCourseId)-Number(!!b.relatedCourseId))
  return [
    table('semesters',s.semesters.map(t => ({id:t.id,name:t.name,week1_monday:t.week1Monday,timezone:t.timezone,
      week_count:t.weekCount})),['id'],true,true),
    table('periods',s.semesters.flatMap(t => t.periods.map(p => ({semester_id:t.id,period_no:p.periodNo,
      start_minute:p.startMinute,end_minute:p.endMinute}))),['semester_id','period_no']),
    table('import_sources',state.sources.map(v => ({id:v.id,content_hash:v.hash,source_kind:v.kind,
      original_text:v.text,local_asset_refs_json:JSON.stringify(v.images),reference_at:v.referenceAt,created_at:v.time}))),
    table('items',sorted.map(i => ({...unit(i),kind:i.kind,location:i.location,related_course_id:i.relatedCourseId,
      source_id:state.sourceIds[i.id] ?? null, priority:i.priority,priority_source:i.prioritySource,
      completed_at:done.get('item:'+i.id) ?? null,deleted_at:state.deleted[i.id] ?? null,
      pending_courses_json:i.pendingCourses?.length?JSON.stringify(i.pendingCourses):null,
      pending_time_json:i.pendingTime?JSON.stringify(i.pendingTime):null,
      reminder_minutes:i.reminderMinutes ?? null,importance:i.importance ?? 50})),['id'],true,true),
    table('task_steps',s.steps.map((v,j) => ({...unit(v), item_id:v.itemId, ordinal:j,
      completed_at:done.get('step:'+v.id) ?? null})),['id'],true,true),
    table('step_dependencies',s.dependencies.map(d => ({item_id:parents.get(d.predecessorId)!,
      predecessor_id:d.predecessorId,successor_id:d.successorId})),['predecessor_id','successor_id']),
    table('course_rules',s.courseRules.map(r => ({id:r.id,item_id:r.itemId,semester_id:r.semesterId,weekday:r.weekday,
      start_period:r.startPeriod,end_period:r.endPeriod,teacher:r.teacher,location:r.location,revision:r.revision}))),
    table('course_rule_weeks',s.courseRules.flatMap(r => r.weeks.map(n => ({rule_id:r.id,week_no:n}))),['rule_id','week_no']),
    table('course_exceptions',s.courseExceptions.map(e => ({id:e.id,rule_id:e.ruleId,original_local_date:e.originalLocalDate,
      action:e.action,start_at:stamp(e.startAt),end_at:stamp(e.endAt),location:e.location,revision:e.revision}))),
    table('schedule_blocks',s.blocks.map(b => ({id:b.id,item_id:b.itemId,step_id:b.stepId,start_at:ms(b.startAt),
      end_at:ms(b.endAt),mobility:b.mobility,source:b.source,status:b.status,revision:b.revision})),['id'],true,true),
    table('user_preferences',[{id:1,timezone:prefs.timezone,settings_json:JSON.stringify({prefs,options:state.options})}],
      ['id'],false,true),
    table('availability_rules',s.preferences.rules.map((r,i) => ({id:String(i).padStart(5,'0'),
      weekday:r.weekday,local_date:r.localDate,start_minute:r.startMinute,end_minute:r.endMinute,rule_kind:r.kind,
      weight:r.weight,reason:r.reason}))),
    table('completion_events',state.completions.map(e => ({id:e.id,operation_id:e.operationId,item_id:e.itemId,
      step_id:e.stepId,completed_at:e.completedAt,revoked_at:e.revokedAt,actual_minutes:e.actualMinutes,original_end_at:e.originalEndAt ?? null}))),
    table('reminders',state.reminders.map(r => ({id:r.id,logical_key:r.key,item_id:r.itemId,block_id:r.blockId,
      occurrence_id:r.occurrence,purpose:r.purpose,trigger_at:r.at,desired_state:r.desired,actual_state:r.actual,
      system_reminder_id:r.systemId === null ? null : String(r.systemId),revision:r.revision,read_at:r.readAt,
      payload_json:JSON.stringify({title:r.title,message:r.message,historical:r.historical})})),['id'],false,true),
    table('app_metadata',[{key:'messages',value:JSON.stringify(state.messages)},
      {key:'ai_threads',value:JSON.stringify(state.threads ?? [])},
      {key:'pending_calendars',value:JSON.stringify(s.pendingCalendars ?? [])},
      {key:'missed',value:JSON.stringify(state.missed)}],['key'])
  ]
}

// SQL identifiers come solely from project(), never from a model or user payload.
export async function persist(db: Connection, previous: State, state: State, now: number, full=false): Promise<void> {
  const old = project(previous)
  const current = project(state)
  const first = full || !(await db.rows('SELECT id FROM user_preferences LIMIT 1')).length
  for (let i=current.length-1; i>=0; i--) {
    const t = current[i]
    for (const [key,row] of old[i].rows) {
      if (!t.rows.has(key)) {
        await db.run('DELETE FROM ' + t.name + ' WHERE ' + t.pk.map(k=>k+'=?').join(' AND '), t.pk.map(k=>row[k]))
      }
    }
  }
  for (let i=0; i<current.length; i++) {
    const t = current[i]
    for (const [key,row] of t.rows) {
      const before = old[i].rows.get(key)
      if (!full && !(first && ['user_preferences','availability_rules'].includes(t.name)) &&
        JSON.stringify(row) === JSON.stringify(before)) continue
      if (t.created) row.created_at = now
      if (t.updated) row.updated_at = now
      if (t.name === 'user_preferences') row.revision = state.schedule.revision
      const keys = Object.keys(row)
      const updates = keys.filter(k => !t.pk.includes(k) && k !== 'created_at')
      const sql = 'INSERT INTO ' + t.name + '(' + keys.join(',') + ') VALUES(' + keys.map(() => '?').join(',') +
        ') ON CONFLICT(' + t.pk.join(',') + ') DO ' + (updates.length ?
          'UPDATE SET ' + updates.map(k => k+'=excluded.'+k).join(',') : 'NOTHING')
      await db.run(sql,keys.map(k => row[k]))
    }
  }
  await db.run("UPDATE app_metadata SET value=? WHERE key='planning_revision' AND value=?",
    [String(state.schedule.revision),String(previous.schedule.revision)])
}
