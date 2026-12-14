import type { AvailabilityRule, CalendarHint, Semester, Period, Preferences } from './Contracts'
import type { Options, State } from './State'
import { copy } from './State'
import { at,hm,weekday,live } from './Time'
import { bindSemester } from './Pending'
import { numberField } from './Editor'
import { assertPreferences, requireRule, pruneCourseExceptions } from './Rules'
import { parseHM, DAYS } from './Views'

export interface RuleGroup {
  rule: AvailabilityRule
  days: number[]
  positions:number[]
  label:string
  summary:string
}

export function optionNumber(options:Options,field:string,raw:string):Options {
  const value=numberField(raw,-1,43200,'提醒时间')
  return {...options,[field]:value}
}

export function periodText(term:Semester|CalendarHint|undefined):string {
  return term?.periods.map((v,j)=>(v.periodNo!==j+1?'第'+v.periodNo+'节 ':'')+hm(v.startMinute)+'-'+hm(v.endMinute)).join('\n') ?? ''
}

export function semester(id:string,name:string,monday:string,count:string,periods:string,tz:string):Semester {
  const start=monday.trim()
  at(start,0,tz)
  requireRule(weekday(start)===1,'第一教学周必须从周一开始')
  requireRule(name.trim(),'请输入学期名称')
  const times=parsePeriods(periods)
  requireRule(times.length,'请填写本学期实际节次')
  return {id,name:name.trim(),week1Monday:start,weekCount:numberField(count,1,53,'学期周数'),timezone:tz,periods:times}
}

export function parsePeriods(periods:string):Period[] {
  const times:Period[]=[]
  for (const entry of periods.trim().split(/[\n,，;；]+/).filter(r=>!!r.trim())) {
    const label=entry.trim().match(/^第\s*(\d+)\s*节\s*/)
    const no=label?numberField(label[1],1,99,'节次'):(times[times.length-1]?.periodNo ?? 0)+1
    requireRule(!times.length || no>times[times.length-1].periodNo,'节次应从小到大填写')
    const pair=entry.trim().slice(label?.[0].length ?? 0).split(/\s*[-–~～至]\s*/)
    requireRule(pair.length===2,'请按每行 08:00-08:45 填写实际节次')
    const a=parseHM(pair[0]),b=pair[1]==='24:00'?1440:parseHM(pair[1])
    requireRule(a<b && (!times.length || times[times.length-1].endMinute<=a),'请按时间顺序填写，节次不能交叉')
    times.push({periodNo:no,startMinute:a,endMinute:b})
  }
  requireRule(times.length<=99 && times.every(p=>p.periodNo<=99),'请核对节次数量')
  return times
}

export function calendarInput(id:string,name:string,monday:string,count:string,periods:string,tz:string):CalendarHint {
  const start=monday.trim()
  if(start) {
    at(start,0,tz)
    requireRule(weekday(start)===1,'第一教学周必须从周一开始')
  }
  return {id,name:name.trim() || '本学期',week1Monday:start || null,timezone:tz,periods:parsePeriods(periods),
    weekCount:count.trim()?numberField(count,1,53,'学期周数'):null}
}

export function saveTerm(state:State,t:Semester):void {
  const s=state.schedule
  const index=s.semesters.findIndex(v=>v.id===t.id)
  if(index>=0) s.semesters[index]=copy(t)
  else s.semesters.push(copy(t))
  bindSemester(s,t)
  if(index>=0)pruneCourseExceptions(s,new Set(s.courseRules.filter(r=>r.semesterId===t.id).map(r=>r.id)))
  state.options.termId=t.id
}

export function compactRules(rules:AvailabilityRule[]):RuleGroup[] {
  const groups=new Map<string,RuleGroup>()
  rules.forEach((r,pos)=>{
    const key=JSON.stringify([r.localDate,r.startMinute,r.endMinute,r.kind,r.weight,r.reason])
    const group=groups.get(key) ?? {rule:r,positions:[],days:[],summary:'',label:''} as RuleGroup
    group.positions.push(pos)
    if(r.weekday)group.days.push(r.weekday)
    groups.set(key,group)
  })
  return Array.from(groups.values()).map(g=>{
    const r=g.rule
    const index=g.days.slice().sort().join('')
    const days=r.localDate ?? (index==='1234567'?'每天':index==='12345'?'工作日':index==='67'?'周末':
      '周'+g.days.map(d=>DAYS[d-1]).join('、'))
    const kind=r.kind==='AVAILABLE'?'可安排':r.kind==='PROTECTED'?'不安排':'优先安排'
    g.label=(r.reason?r.reason+' · ':'')+kind
    g.summary=(r.localDate?'仅 ':'长期 · ')+days+'  '+hm(r.startMinute)+' – '+hm(r.endMinute)
    return g
  })
}

function ruleKey(r:AvailabilityRule):string {
  return JSON.stringify([r.localDate,r.weekday,r.startMinute,r.endMinute,r.kind,r.weight,r.reason])
}

export function preferenceChanges(before:Preferences,after:Preferences):string[] {
  const old=new Set(before.rules.map(ruleKey))
  const next=new Set(after.rules.map(ruleKey))
  const lines=compactRules(after.rules.filter(r=>!old.has(ruleKey(r)))).map(g=>'新增 · '+g.summary+'  '+g.label)
  compactRules(before.rules.filter(r=>!next.has(ruleKey(r)))).forEach(g=>lines.push('移除 · '+g.summary+'  '+g.label))
  if(before.maxDailyTaskMinutes!==after.maxDailyTaskMinutes || before.minSessionMinutes!==after.minSessionMinutes ||
    before.preferredSessionMinutes!==after.preferredSessionMinutes || before.maxSessionMinutes!==after.maxSessionMinutes ||
    before.breakMinutes!==after.breakMinutes || before.bufferMinutes!==after.bufferMinutes) {
    lines.push(descriptionOf(after)+'，理想时长 '+after.preferredSessionMinutes+' 分钟')
  }
  if(before.preserveExistingPlans!==after.preserveExistingPlans)lines.push((after.preserveExistingPlans?'开启':'关闭')+'优先保留原有时间')
  if(before.defaultSplittable!==after.defaultSplittable)lines.push((after.defaultSplittable?'允许':'不允许')+'拆分新任务')
  return lines
}

export interface WindowFields {
  from:string
  to:string
  days:number[]
  date:string
  kind:string
  label:string
  positions:number[]
}

export function ruleFields(group?:RuleGroup):WindowFields {
  const v=group?.rule
  return {from:v?hm(v.startMinute):'',to:v?hm(v.endMinute):'',days:group?.days ?? [1,2,3,4,5],
    date:v?.localDate ?? '',kind:v?.kind ?? 'PROTECTED',label:v?.reason ?? '',positions:group?.positions ?? []}
}

export function applyWindow(p:Preferences,f:WindowFields):Preferences {
  const a=parseHM(f.from)
  const z=f.to.trim()==='24:00'?1440:parseHM(f.to)
  const day=f.date.trim()
  if(day)at(day,0,p.timezone)
  requireRule((day || f.days.length) && a!==z, '请选择日期和有效的开始、结束时间')
  const next=copy(p)
  next.rules=next.rules.filter((_,i)=>!f.positions.includes(i))
  const days=day?[0]:f.days
  function put(weekday:number,left:number,right:number,following:boolean):void {
    if (left>=right)return
    const localDate=day?(following?new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10):day):null
    const wd=day?null:following?weekday%7+1:weekday
    const r:AvailabilityRule={weekday:wd,localDate,startMinute:left,endMinute:right,kind:f.kind,
      reason:f.label.trim(),weight:f.kind==='PREFERRED'?80:100}
    if (!next.rules.some(v=>v.weekday===wd && v.localDate===localDate && v.startMinute===left &&
      v.endMinute===right && v.kind===r.kind)) next.rules.push(r)
  }
  for (const d of days) {
    put(d,a,z>a?z:1440,false)
    if(z<a)put(d,0,z,true)
  }
  assertPreferences(next)
  return next
}

export function applyPrefs(state:State,p:Preferences):void {
  assertPreferences(p)
  const s=state.schedule
  const old=s.preferences
  for(const unit of [...s.items,...s.steps]) {
    if(!live(unit.status))continue
    if('kind' in unit && !['PROJECT','FLEXIBLE'].includes(unit.kind))continue
    const session=unit.sessionPolicy
    if(session.minMinutes===old.minSessionMinutes && session.preferredMinutes===old.preferredSessionMinutes &&
      session.maxMinutes===(old.maxSessionMinutes ?? 120)){
      session.minMinutes=p.minSessionMinutes
      session.preferredMinutes=p.preferredSessionMinutes
      session.maxMinutes=p.maxSessionMinutes ?? 120
    }
  }
  s.preferences=copy(p)
}

export function descriptionOf(p:Preferences):string {
  return '每天最多 '+p.maxDailyTaskMinutes+' 分钟，单次 '+p.minSessionMinutes+'–'+(p.maxSessionMinutes ?? 120)+
    ' 分钟，休息 '+p.breakMinutes+' 分钟，移动 '+(p.bufferMinutes ?? 0)+' 分钟'
}
