import type { CalendarHint, CourseRule, Draft, Item, PendingCourse, PendingTime, Semester,
  Snapshot, UpsertCourseRule, UpsertItem, DraftOperation } from './Contracts'
import type { State } from './State'
import { copy, newItem } from './State'
import { dateKey, hm, inDay, live, minuteOf, ms, periodLabel, teachingWeeks } from './Time'
import { requireRule } from './Rules'

// Pending sessions retain their IDs when bound, including after restart and backup.
export function pendingItems(s:Snapshot,hidden:string[]=[]):Item[] {
  const ignored=new Set(hidden)
  return s.items.filter(i=>!ignored.has(i.id) && live(i.status) && (!!i.pendingCourses?.length || !!i.pendingTime))
}

export function toSemester(h?:CalendarHint):Semester|undefined {
  if (!h?.week1Monday || !h.weekCount) return undefined
  return {id:h.id,name:h.name,week1Monday:h.week1Monday,weekCount:h.weekCount,periods:copy(h.periods),timezone:h.timezone}
}

export function previewTerms(s:Snapshot,d?:Draft):Semester[] {
  const term=toSemester(d?.calendar)
  return term?[term,...s.semesters.filter(t=>t.id!==term.id)]:s.semesters
}

export function previewCalendar(state:State,d:Draft):CalendarHint|Semester|undefined {
  if(d.calendar)return d.calendar
  const s=state.schedule
  const ids=new Set<string>()
  for(const op of d.operations) {
    if(op.op==='UPSERT_ITEM') {
      for(const row of (op as UpsertItem).value.pendingCourses ?? [])if(row.semesterId)ids.add(row.semesterId)
    } else if(op.op==='UPSERT_COURSE_RULE')ids.add((op as UpsertCourseRule).value.semesterId)
  }
  if(ids.size>1)return undefined
  if(ids.size)return s.semesters.find(t=>ids.has(t.id)) ?? s.pendingCalendars?.find(t=>ids.has(t.id))
  return s.semesters.find(t=>t.id===state.options.termId) ??
    (s.semesters.length===1?s.semesters[0]:!s.semesters.length && s.pendingCalendars?.length===1?s.pendingCalendars[0]:undefined)
}

export function applyCalendar(state:State,d:Draft):void {
  const hint=d.calendar
  if (!hint || !d.operations.some(o=>o.op==='UPSERT_ITEM' && (o as UpsertItem).value.kind==='COURSE')) return
  const s=state.schedule
  const term=toSemester(hint)
  const old=s.semesters.find(t=>t.id===hint.id)
  if (old) {
    requireRule(term && term.week1Monday===old.week1Monday && term.timezone===old.timezone &&
      term.weekCount>=old.weekCount && old.periods.every(p=>!s.courseRules.some(r=>r.semesterId===old.id &&
        r.startPeriod<=p.periodNo && r.endPeriod>=p.periodNo) || term.periods.some(q=>q.periodNo===p.periodNo &&
        q.startMinute===p.startMinute && q.endMinute===p.endMinute)),'这会改变已有课程的时间，请先在学期设置中核对')
  }
  s.pendingCalendars=(s.pendingCalendars ?? []).filter(t=>t.id!==hint.id)
  if (term) {
    s.semesters=s.semesters.filter(t=>t.id!==term.id).concat([term])
    state.options.termId=term.id
  } else {
    s.pendingCalendars.push(copy(hint))
  }
}

export function bindSlot(itemId:string,r:PendingCourse,t?:Semester):CourseRule|undefined {
  if(!t || r.semesterId && r.semesterId!==t.id || !r.startPeriod || !r.endPeriod || !r.weekday ||
    r.endPeriod<r.startPeriod || !t.periods.some(p=>p.periodNo===r.startPeriod) ||
    !t.periods.some(p=>p.periodNo===r.endPeriod))return undefined
  const weeks=r.weeks.slice()
  if (!weeks.length && r.parity) {
    for(let w=1;w<=t.weekCount;w++) {
      if(r.parity==='all' || w%2===(r.parity==='odd'?1:0))weeks.push(w)
    }
  }
  if (!weeks.length || weeks.some(w=>w>t.weekCount)) return undefined
  return {id:r.id,itemId,weekday:r.weekday,startPeriod:r.startPeriod,endPeriod:r.endPeriod,
    semesterId:t.id,weeks,teacher:r.teacher,location:r.location,revision:1}
}

// Manual changes stay in this preview. Keep pending session IDs stable when
// a partially known calendar becomes complete or is edited back to partial.
export function setDraftCalendar(d:Draft,hint:CalendarHint):void {
  const term=toSemester(hint)
  const oldId=d.calendar?.id
  d.calendar=copy(hint)
  d.inferredWeekCount=false
  const items=d.operations.filter(o=>o.op==='UPSERT_ITEM').map(o=>(o as UpsertItem).value)
  for (const i of items.filter(v=>v.kind==='COURSE')) {
    const pending=copy(i.pendingCourses ?? [])
    d.operations=d.operations.filter(op=>{
      if(op.op!=='UPSERT_COURSE_RULE' || op.expectedRevision!==null)return true
      const r=(op as UpsertCourseRule).value
      if(r.itemId!==i.id || (r.semesterId!==hint.id && r.semesterId!==oldId))return true
      pending.push({id:r.id,semesterId:hint.id,weekday:r.weekday,startPeriod:r.startPeriod,
        endPeriod:r.endPeriod,weeks:r.weeks,teacher:r.teacher,location:r.location,parity:null})
      return false
    })
    const rest:PendingCourse[]=[]
    for(const row of pending) {
      if(row.semesterId && row.semesterId!==hint.id && row.semesterId!==oldId) {rest.push(row); continue}
      row.semesterId=hint.id
      const rule=bindSlot(i.id,row,term)
      if(rule)d.operations.push({op:'UPSERT_COURSE_RULE',value:rule,expectedRevision:null})
      else rest.push(row)
    }
    if(pending.length)i.pendingCourses=rest
  }
}

export function bindSemester(s:Snapshot,t:Semester,allowUnbound=true):number {
  let count=0
  s.pendingCalendars=(s.pendingCalendars ?? []).filter(h=>h.id!==t.id)
  for (const i of s.items) {
    if(!i.pendingCourses?.length || !live(i.status))continue
    const rest:PendingCourse[]=[]
    for(const slot of i.pendingCourses) {
      const rule=allowUnbound || slot.semesterId?bindSlot(i.id,slot,t):undefined
      if(rule) {
        s.courseRules.push(rule)
        count++
      } else rest.push(slot)
    }
    i.pendingCourses=rest
  }
  return count
}

// Handle previously saved previews with semesterId="unbound" or a lost incomplete
// slot. Do not bypass updates to existing rules or cancellations.
export function upgradePreview(state:State,d:Draft,uid:()=>string):boolean {
  const s=state.schedule
  let changed=false
  for (const op of d.operations.filter(o=>o.op==='UPSERT_ITEM' && o.expectedRevision===null)) {
    const i=(op as UpsertItem).value
    const qs=d.ambiguities.filter(q=>q.targetId===i.id)
    if(i.kind==='COURSE' && qs.some(q=>['semesterId','courseRule'].includes(q.field))) {
      const terms=previewTerms(s,d)
      const term=terms.find(t=>t.id===state.options.termId) ?? (terms.length===1?terms[0]:undefined)
      const rules=d.operations.filter(o=>o.op==='UPSERT_COURSE_RULE' && (o as UpsertCourseRule).value.itemId===i.id)
      if (rules.some(o=>o.expectedRevision!==null))continue
      for(const o of rules) {
        const r=(o as UpsertCourseRule).value
        const row:PendingCourse={id:r.id,semesterId:r.semesterId==='unbound'?null:r.semesterId,weekday:r.weekday,
          startPeriod:r.startPeriod,endPeriod:r.endPeriod,weeks:r.weeks,teacher:r.teacher,location:r.location,parity:null}
        const linked=bindSlot(i.id,row,term)
        if (linked) (o as UpsertCourseRule).value=linked
        else {
          d.operations=d.operations.filter(x=>x!==o)
          i.pendingCourses=(i.pendingCourses ?? []).concat([row])
        }
      }
      if (!rules.length && !i.pendingCourses?.length) {
        i.pendingCourses=[{id:uid(),semesterId:null,weekday:null,startPeriod:null,endPeriod:null,weeks:[],
          teacher:null,location:i.location,parity:null}]
      }
      d.ambiguities=d.ambiguities.filter(q=>q.targetId!==i.id || !['semesterId','courseRule'].includes(q.field))
      d.notices=(d.notices ?? []).filter(v=>!/(未提供|缺少|没有|未设置|缺失|无法).*(学期|节次|周次)/.test(v))
      changed=true
    }
    if (i.kind==='FIXED' && qs.some(q=>q.field==='endAt') &&
      !d.operations.some(o=>o.op==='UPSERT_BLOCK' && 'value' in o && 'itemId' in o.value && o.value.itemId===i.id)) {
      const raw=qs.find(q=>q.field==='endAt')?.proposedValue
      const start=raw?ms(raw):0,zone=s.preferences.timezone
      if(!i.pendingTime) {
        i.pendingTime={localDate:start?dateKey(start,zone):null,startMinute:start?minuteOf(start,zone):null,
          endMinute:null,minutes:null,relativeDay:null}
      }
      d.ambiguities=d.ambiguities.filter(q=>q.targetId!==i.id || !['startAt','endAt'].includes(q.field))
      changed=true
    }
    if (['FLEXIBLE','PROJECT'].includes(i.kind) && !i.estimatedMinutes && qs.some(q=>q.field==='estimatedMinutes')) {
      if(!i.deadlineAt && !i.earliestStartAt && !i.executionWindows?.length)i.pendingTime=emptyTime()
      else i.estimatedMinutes=i.remainingMinutes=Math.min(s.preferences.preferredSessionMinutes,30)
      d.ambiguities=d.ambiguities.filter(q=>q.targetId!==i.id || q.field!=='estimatedMinutes')
      if(i.estimatedMinutes)d.notices=(d.notices ?? []).concat(['「'+i.title+'」暂按 '+i.estimatedMinutes+' 分钟规划，可调整。'])
      changed=true
    }
    for (const q of qs) if(['duplicate','review'].includes(q.field) && q.blocking) {q.blocking=false;changed=true}
  }
  if (changed) {d.plan=null;d.draftRevision++}
  return changed
}

export function courseHint(r:PendingCourse):string {
  const parts=[r.weekday?'星期'+'一二三四五六日'[r.weekday-1]:'星期待补']
  if(r.startPeriod) parts.push('第 '+periodLabel(r.startPeriod,r.endPeriod ?? r.startPeriod)+' 节')
  else parts.push('节次待补')
  return parts.join(' · ')
}

export function weekHint(r:PendingCourse):string {
  return r.weeks.length?teachingWeeks(r.weeks):r.parity==='all'?'每周':r.parity==='odd'?'单周':r.parity==='even'?'双周':'周次待补'
}

export function timeHint(h:PendingTime):string {
  if(!h.localDate && !h.relativeDay && h.startMinute===null && h.endMinute===null)return '时间待定'+(h.minutes?' · '+h.minutes+' 分钟':'')
  const day=h.localDate ?? (h.relativeDay?h.relativeDay+'（日期待核对）':'日期待定')
  if(h.startMinute===null && h.endMinute!==null)return day+'  '+hm(h.endMinute)+' 结束，开始待定'
  const start=h.startMinute===null?'时间待定':hm(h.startMinute)
  const end=h.endMinute!==null?'–'+hm(h.endMinute):h.minutes?' · '+h.minutes+' 分钟':''
  return day+'  '+start+end+(h.startMinute!==null && !end?' 开始，结束待定':'')
}

export function pendingOnDay(s:Snapshot,day:string):Item[] {
  return pendingItems(s).filter(i=>i.pendingTime?.localDate===day || i.pendingCourses?.some(r=>{
    const term=s.semesters.find(t=>t.id===r.semesterId)
    return !!term && !!r.weekday && r.weeks.some(w=>inDay(term.week1Monday,(w-1)*7+r.weekday!-1)===day)
  }))
}

export function partialDraft(state:State,items:Item[],id:string):Draft {
  const operations:DraftOperation[]=items.map(i=>({op:'UPSERT_ITEM',value:copy(i),expectedRevision:i.revision}))
  const parents=new Set(items.filter(i=>['FLEXIBLE','PROJECT'].includes(i.kind)).map(i=>i.id))
  const steps=state.schedule.steps.filter(v=>parents.has(v.itemId) && v.status!=='CANCELLED')
  const stepIds=new Set(steps.map(v=>v.id))
  for (const x of steps)operations.push({op:'UPSERT_STEP',value:copy(x),expectedRevision:x.revision})
  const keys=new Set(items.flatMap(i=>(i.pendingCourses ?? []).map(r=>r.semesterId)).filter(k=>!!k))
  const d:Draft={id,baseRevision:state.schedule.revision,draftRevision:1,operations,
    dependencies:copy(state.schedule.dependencies.filter(e=>stepIds.has(e.predecessorId) && stepIds.has(e.successorId))),
    dependencyReplaceItemIds:Array.from(new Set(steps.map(v=>v.itemId))),ambiguities:[],plan:null,summary:'补充日程信息'}
  const hint=state.schedule.pendingCalendars?.find(t=>keys.has(t.id))
  if (hint && keys.size===1) d.calendar=copy(hint)
  return d
}

export function emptyTime():PendingTime {
  return {localDate:null,startMinute:null,endMinute:null,minutes:null,relativeDay:null}
}

export function textDraft(state:State,text:string,id:string,itemId:string,images=0):Draft {
  const raw=text.trim()
  requireRule(raw.length>0 || images>0,'请先添加文字或图片')
  const p=state.schedule.preferences
  const i=newItem(itemId,raw.split('\n')[0].trim().slice(0,80) || '图片日程','FLEXIBLE',p)
  if (i.title!==raw)i.description=raw.slice(0,10000)
  i.pendingTime=emptyTime()
  return {id,baseRevision:state.schedule.revision,draftRevision:1,
    operations:[{op:'UPSERT_ITEM',value:i,expectedRevision:null}],dependencies:[],dependencyReplaceItemIds:[],
    ambiguities:[],plan:null,summary:'按原内容导入',notices:images?['这条日程将保留原图，方便之后查看和补充。']:[]}
}

export function hidePending(state:State,ids:string[],hide:boolean):void {
  const active=new Set(pendingItems(state.schedule).map(i=>i.id))
  const hidden=new Set((state.options.hiddenPending ?? []).filter(id=>active.has(id)))
  for(const id of ids) {
    if(hide && active.has(id))hidden.add(id)
    else hidden.delete(id)
  }
  state.options.hiddenPending=Array.from(hidden)
}

// A point is deliberately not a Block. It cannot be dragged as an interval,
// reserve a minute in the solver, or be counted as completed work.
export interface StartPoint {
  itemId:string
  day:string
  minute:number
  title:string
  place:string
}

export interface PointGroup {
  key:string
  dayIndex:number
  minute:number
  points:StartPoint[]
}

export function startPoints(s:Snapshot,day:string,history=false):StartPoint[] {
  const rows:StartPoint[]=[]
  for (const i of s.items) {
    const h=i.pendingTime
    if (!h || h.localDate!==day || h.startMinute===null || h.endMinute!==null ||
      !(live(i.status) || history && i.status==='COMPLETED')) continue
    rows.push({day,minute:h.startMinute,itemId:i.id,title:i.title,place:i.location ?? ''})
  }
  return rows.sort((a,b)=>a.minute-b.minute || a.itemId.localeCompare(b.itemId))
}

// Group visually adjacent labels only. The point and its actual start are unchanged.
export function pointGroups(s:Snapshot,days:string[],history=false):PointGroup[] {
  const result:PointGroup[]=[]
  days.forEach((day,dayIndex)=>{
    for(const p of startPoints(s,day,history)) {
      const prior=result[result.length-1]
      if (prior && prior.dayIndex===dayIndex && p.minute-prior.minute<35) {
        prior.points.push(p)
        prior.key+='-'+p.itemId
      } else {
        result.push({key:day+'-'+p.itemId,dayIndex,minute:p.minute,points:[p]})
      }
    }
  })
  return result
}

export interface Guidance {
  missing:string
  effect:string
  example:string
}

export function guidanceFor(s:Snapshot,i:Item|undefined,d?:Draft):Guidance {
  if(!i)return {missing:'',effect:'',example:''}
  const h=i.pendingTime
  if (i.kind==='COURSE') {
    const missing=new Set<string>()
    const terms=previewTerms(s,d)
    for(const r of i.pendingCourses ?? []) {
      const term=terms.find(t=>t.id===r.semesterId)
      const calendar=d?.calendar ?? term ?? s.pendingCalendars?.find(t=>t.id===r.semesterId)
      if(!calendar?.week1Monday)missing.add('开学周一')
      if(!calendar?.weekCount && !r.weeks.length)missing.add('学期周数')
      if(!r.weekday)missing.add('星期')
      if(!r.weeks.length && !r.parity)missing.add('上课周次')
      if(!r.startPeriod || !r.endPeriod)missing.add('上课节次')
      else if(!calendar?.periods.some(p=>p.periodNo===r.startPeriod) ||
        !calendar.periods.some(p=>p.periodNo===r.endPeriod))missing.add('节次时间')
      if(calendar?.weekCount && r.weeks.some(w=>w>calendar.weekCount!))missing.add('学期周数')
    }
    const example=missing.has('开学周一')?'本周是第 3 周，共 18 周':missing.has('星期') ||
      missing.has('上课节次') || missing.has('上课周次')?'每周三第 1–2 节，第 1 到 16 周':
      missing.has('节次时间')?'第 1 节 8:00–8:45，第 2 节 8:55–9:40':'这学期共 18 周'
    return {missing:Array.from(missing).join('、') || '学期与节次',
      effect:'补齐后会按周次加入课表，自动避开上课时段。',example}
  }
  if(i.kind==='FLEXIBLE' || i.kind==='PROJECT')return {missing:'执行时间或规划意愿',
    effect:'任务已保留。可以只记下来，也可以让 AI 在空档中安排。',example:'预计 40 分钟，帮我找个空档'}
  if(h && h.localDate && h.startMinute!==null)return {missing:'结束时间',effect:'课表会标出开始时间，暂不占用时长。',
    example:'持续半小时'}
  if(h?.relativeDay)return {missing:'通知日期',effect:'补上发布时间后，才可以换算相对日期。',example:'这条通知是昨天发的'}
  if(h && h.startMinute!==null)return {missing:h.endMinute===null?'日期、结束时间':'日期',
    effect:'确定日期后才能在课表上定位。',example:'活动在明天，持续 45 分钟'}
  return {missing:h?.localDate?'起止时间':'日期和时间',effect:'暂不占用时段，也不会触发开始提醒。',
    example:h?.localDate?'下午 3 点开始，4 点结束':'明天下午 3 点开始，在 A302'}
}

export function incompleteSummary(items:Item[]):string {
  const classes=items.filter(i=>i.kind==='COURSE').length
  const fixed=items.filter(i=>i.kind==='FIXED').length
  const tasks=items.length-classes-fixed
  const parts:string[]=[]
  if(classes)parts.push(classes+' 门课程')
  if(fixed)parts.push(fixed+' 项活动')
  if(tasks)parts.push(tasks+' 项任务')
  return parts.join(' · ')
}
