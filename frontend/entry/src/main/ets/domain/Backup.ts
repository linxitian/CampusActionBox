import type { Snapshot } from './Contracts'
import type { State, Options, Completion, DraftRecord } from './State'
import { emptyState, copy, preferences } from './State'
import { dateKey, deviceZone, DAY, iso, live, ms, occupied } from './Time'
import { matches } from './Shapes'
import { requireRule, assertDomain, assertPreferences, protectCalendar } from './Rules'
import { expire } from './Lifecycle'
import { reconcileDesired } from './Reminder'

export const MAX_BACKUP=16*1024*1024
type Settings=Omit<Options,'avatar'|'readIds'|'keepImages'|'setupFinished'|'hiddenPending'>
interface Tombstone {id:string;deletedAt:number}
interface Backup {
  format:string
  version:number
  exportedAt:string
  schedule:Snapshot
  deleted:Tombstone[]
  settings:Settings
  completions:Completion[]
}

// A backup contains confirmed data only. Use an allowlist for settings and no
// foreign URIs, paths, credentials, drafts, private images or reminder handles.
export function pack(state:State,now:number):string {
  const o=state.options
  const settings:Settings={nickname:o.nickname,termId:o.termId,theme:o.theme,view:o.view,weekStart:o.weekStart,
    reducedMotion:o.reducedMotion,overdue:o.overdue,notifyChanges:o.notifyChanges,courseLead:o.courseLead,
    fixedLead:o.fixedLead,dueLead:o.dueLead,taskLead:o.taskLead,disabledRules:o.disabledRules ?? []}
  const schedule=copy(state.schedule)
  delete schedule.dailyUsage
  const deleted=Object.keys(state.deleted).map(id=>({id,deletedAt:state.deleted[id]}))
  const data:Backup={format:'CampusActionBox',version:1,exportedAt:iso(now),schedule,settings,deleted,
    completions:state.completions.filter(e=>e.revokedAt===null)}
  requireRule(matches(data,'BackupV1'),'部分数据不符合备份格式，请先核对')
  return JSON.stringify(data)
}

function acceptedEvents(data:Backup,now:number):void {
  const s=data.schedule
  const parents=new Map(s.items.map(i=>[i.id,i]))
  const steps=new Map(s.steps.map(x=>[x.id,x]))
  const ids=new Set<string>(), ops=new Set<string>(), seen=new Set<string>()
  const usage=new Map<string,boolean>()
  for (const event of data.completions) {
    const parent=parents.get(event.itemId)
    const step=event.stepId ? steps.get(event.stepId):null
    const key=event.stepId?'step:'+event.stepId:'item:'+event.itemId
    if(event.actualMinutes!==null) {
      requireRule(!usage.has(event.itemId) || usage.get(event.itemId)===!!event.stepId,'总用时与分步用时不能同时计入')
      usage.set(event.itemId,!!event.stepId)
    }
    requireRule(parent && parent.kind!=='COURSE' && event.completedAt<=Math.min(ms(data.exportedAt),now+300000) &&
      (event.stepId ? step?.itemId===parent.id && step.status==='COMPLETED' :
        ['COMPLETED','ARCHIVED'].includes(parent.status)),'完成记录与事项状态不一致')
    requireRule(!event.originalEndAt || (parent.kind==='FIXED' && Number.isFinite(new Date(event.originalEndAt).getTime()) &&
      s.blocks.some(b=>b.itemId===parent.id && event.originalEndAt!>=ms(b.endAt))),'原时段不符合备份规范')
    requireRule(!seen.has(key) && !ids.has(event.id) && !ops.has(event.operationId),'完成记录重复')
    ids.add(event.id)
    ops.add(event.operationId)
    seen.add(key)
  }
  for(const i of s.items) requireRule(i.status!=='COMPLETED' || seen.has('item:'+i.id),'事项缺少完成记录')
  for(const v of s.steps) requireRule(v.status!=='COMPLETED' || seen.has('step:'+v.id),'步骤缺少完成记录')
}

export function unpack(raw:string,now:number,zone=deviceZone()):State {
  requireRule(!!raw && raw.length<=MAX_BACKUP,'文件为空或超过 16 MB')
  let data:Backup
  try {data=JSON.parse(raw) as Backup} catch (_) {throw Error('无法解析备份，请选择原始 JSON 文件')}
  requireRule(matches(data,'BackupV1'),'文件不完整、版本不支持或包含未知字段')
  const s=data.schedule
  requireRule(!s.dailyUsage && ms(s.horizonEnd)>ms(s.now) && ms(data.exportedAt)<=now+300000,
    '请检查备份中的时间和本机日期')
  requireRule(s.courseRules.reduce((t,r)=>t+r.weeks.length,0)<=50000 &&
    s.semesters.length<=500 && s.items.length<=20000 && s.steps.length<=50000,'备份中的数据规模超过支持范围')
  const out=emptyState(now,zone)
  s.preferences.timezone=zone
  s.now=iso(now)
  s.horizonEnd=iso(now+7*DAY)
  out.schedule=s
  out.options={...out.options,...data.settings,setupFinished:true}
  requireRule(!out.options.termId || s.semesters.some(t=>t.id===out.options.termId),'当前学期不存在')
  for (const t of s.semesters) dateKey(now,t.timezone)
  assertPreferences({...s.preferences,rules:data.settings.disabledRules ?? []})
  assertDomain(s)
  for(const collection of [s.items,s.steps,s.blocks,s.courseExceptions,s.courseRules]) {
    for (const v of collection) requireRule(v.revision>0 && v.revision<Number.MAX_SAFE_INTEGER,'备份记录版本无效')
  }
  acceptedEvents(data,now)
  out.completions=data.completions
  const byId=new Map(s.items.map(i=>[i.id,i]))
  for(const v of data.deleted) {
    const prior=byId.get(v.id)
    requireRule(prior && !live(prior.status) && v.deletedAt<=Math.min(ms(data.exportedAt),now+300000) && !out.deleted[v.id],'已删除标记不匹配')
    out.deleted[v.id]=v.deletedAt
  }
  const locks=s.blocks.filter(b=>occupied(b) && b.mobility==='LOCKED' && ms(b.endAt)>now)
    .sort((a,b)=>ms(a.startAt)-ms(b.startAt))
  requireRule(!locks.some((b,j)=>j>0 && ms(b.startAt)<ms(locks[j-1].endAt)),'备份中的锁定时段相互重叠')
  expire(out,now)
  protectCalendar(out,now)
  return out
}

export function defaults(state:State):void {
  const old=state.options
  state.schedule.preferences=preferences(state.schedule.preferences.timezone)
  state.options={...emptyState().options,nickname:old.nickname,avatar:old.avatar,termId:old.termId,readIds:old.readIds,setupFinished:old.setupFinished,hiddenPending:old.hiddenPending}
}

export function originalPaths(state:State,drafts:DraftRecord[]):Set<string> {
  const files=new Set(state.sources.flatMap(x=>x.images))
  for(const d of drafts) {
    for(const p of d.images)files.add(p)
    for(const p of d.lastInput?.images ?? [])files.add(p)
  }
  return files
}

export function prepareRestore(input:State,revision:number,now:number):State {
  const state=copy(input)
  state.schedule.revision=revision+1
  state.schedule.now=iso(now)
  state.schedule.horizonEnd=iso(now+7*DAY)
  assertDomain(state.schedule)
  reconcileDesired(state,now)
  return state
}
