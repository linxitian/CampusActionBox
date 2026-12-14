import type { CalendarHint, CourseRule, Draft, Interval, Item, PendingCourse, PendingTime, Semester,
  Snapshot, UpsertCourseRule, UpsertItem, DraftOperation } from './Contracts'
import type { State } from './State'
import { copy, newItem } from './State'
import { at, dateKey, hm, inDay, iso, live, minuteOf, ms, periodLabel, teachingWeeks, weekday } from './Time'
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

export function pendingWindow(h:PendingTime|null|undefined,zone:string):Interval|null {
  if (!h?.localDate) return null
  let startMin=h.startMinute ?? 0
  let endDay=inDay(h.localDate,1),endMin=0
  if (h.endMinute!==null && h.endMinute!==undefined) {
    if (h.startMinute!==null && h.endMinute<h.startMinute) {
      endDay=inDay(h.localDate,1)
      endMin=h.endMinute
    } else if (h.endMinute>startMin) {
      endDay=h.localDate
      endMin=h.endMinute
    } else {
      startMin=0
    }
  }
  return {startAt:iso(at(h.localDate,startMin,zone)),endAt:iso(at(endDay,endMin,zone))}
}

export function needsTextParse(i:Item):boolean {
  const h=i.pendingTime
  return !!h && !h.localDate && h.startMinute===null && h.endMinute===null && !h.relativeDay &&
    !i.deadlineAt && !i.earliestStartAt && !i.executionWindows?.length
}

export function sourceTextOf(i:Item):string {
  const title=i.title.trim(),desc=i.description.trim()
  if (desc && title && desc.includes(title)) return desc
  return [title,desc].filter(Boolean).join('\n')
}

function validYmd(y:number,m:number,d:number):string|null {
  if (m<1 || m>12 || d<1 || d>31) return null
  const dt=new Date(Date.UTC(y,m-1,d))
  if (dt.getUTCFullYear()!==y || dt.getUTCMonth()!==m-1 || dt.getUTCDate()!==d) return null
  return String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0')
}

function explicitDatesInText(raw:string,today:string):string[] {
  const y0=Number(today.slice(0,4)),m0=Number(today.slice(5,7)),d0=Number(today.slice(8,10))
  const found=new Set<string>()
  const spans:Array<[number,number]>=[]
  const full=/(?:\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?<![\d/.-])\d{1,2}\/\d{1,2}(?![\d/.-]))/g
  let m:RegExpExecArray|null
  while ((m=full.exec(raw))!==null) {
    spans.push([m.index,m.index+m[0].length])
    const nums=(m[0].match(/\d+/g) ?? []).map(Number)
    let y=y0,mo=0,da=0
    if (nums.length===3) {y=nums[0];mo=nums[1];da=nums[2]}
    else {
      mo=nums[0];da=nums[1]
      const before=raw.slice(Math.max(0,m.index-4),m.index)
      if (before.includes('去年')) y--
      else if (before.includes('明年') || (!before.includes('今年') && m0>=10 && mo<=3)) y++
    }
    const isoDay=validYmd(y,mo,da)
    if (isoDay) found.add(isoDay)
  }
  const bare=/(?<![\d月./年\-第栋座])(\d{1,2})\s*[日号](?![楼室门厅线桌位座排组班批号])/g
  while ((m=bare.exec(raw))!==null) {
    if (spans.some(s=>m!.index>=s[0] && m!.index<s[1])) continue
    const da=Number(m[1])
    const before=raw.slice(Math.max(0,m.index-4),m.index)
    let y=y0,mo=m0
    if (/下个?月/.test(before)) {mo===12?(y++,mo=1):mo++}
    else if (/上个?月/.test(before)) {mo===1?(y--,mo=12):mo--}
    else if (!/本|这个?月/.test(before) && da<d0) {mo===12?(y++,mo=1):mo++}
    const isoDay=validYmd(y,mo,da)
    if (isoDay) found.add(isoDay)
  }
  return Array.from(found)
}

function relativeDayInText(raw:string,today:string):string|null {
  if (/第\s*(?:\d{1,2}|[一二三四五六七八九十两]+)\s*(?:教学)?周/.test(raw)) return null
  const tokens=raw.match(/大后天|后天|今天|今晚|今日|明天|明晚|明早|明日|月底|月末|本月结束|(?:\d{1,3}|[一二两三四五六七八九十])天后|(?:本|这|下下?)?(?:周|星期)[一二三四五六日天]/g) ?? []
  if (new Set(tokens).size!==1) return null
  const token=tokens[0]
  if (!token) return null
  if (token==='大后天') return inDay(today,3)
  if (token==='后天') return inDay(today,2)
  if (/明天|明晚|明早|明日/.test(token)) return inDay(today,1)
  if (/今天|今晚|今日/.test(token)) return today
  if (/月底|月末|本月结束/.test(token)) {
    const y=Number(today.slice(0,4)),m=Number(today.slice(5,7))
    const last=new Date(Date.UTC(y,m,0)).getUTCDate()
    return validYmd(y,m,last)
  }
  const after=token.match(/^(\d{1,3}|[一二两三四五六七八九十])天后$/)
  if (after) {
    const v=after[1]
    const n=/^\d+$/.test(v)?Number(v):v==='两'?2:'零一二三四五六七八九十'.indexOf(v)
    return n>0?inDay(today,n):null
  }
  const wk=token.match(/^(本|这|下|下下)?(?:周|星期)([一二三四五六日天])$/)
  if (wk) {
    const target='一二三四五六日'.indexOf(wk[2]==='天'?'日':wk[2])+1
    let offset=target-weekday(today)
    if (wk[1]==='下' || wk[1]==='下下') offset+=7*wk[1].length
    else if (!wk[1] && offset<0) offset+=7
    return inDay(today,offset)
  }
  return null
}

function clockMinuteOf(period:string,hourText:string,colonMin:string,dianMin:string):number|null {
  let hour=Number(hourText)
  const mins=colonMin?Number(colonMin):dianMin==='半'?30:dianMin?Number(dianMin.replace(/\D/g,'')):0
  if (hour<0 || hour>24 || mins<0 || mins>59) return null
  if (['下午','晚上','傍晚'].includes(period) && hour>=1 && hour<=11) hour+=12
  else if (period==='中午' && hour>=1 && hour<=5) hour+=12
  const total=hour*60+mins
  return total>=0 && total<=1440?total:null
}

export interface TextTiming {
  hint:PendingTime
  deadline:boolean
}

export function inferTextTiming(text:string,now:number,zone:string):TextTiming|null {
  const raw=text.trim()
  if (!raw) return null
  const today=dateKey(now,zone)
  const explicit=explicitDatesInText(raw,today)
  const day=explicit.length===1?explicit[0]:!explicit.length?relativeDayInText(raw,today):null
  if (!day) return null
  let startMin:number|null=null,endMin:number|null=null
  const range=raw.match(/(上午|早上|早晨|中午|下午|晚上|傍晚)?\s*(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)\s*[-~—–～至到]\s*(上午|早上|早晨|中午|下午|晚上|傍晚)?\s*(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)/)
  if (range) {
    const p1=range[1] ?? '',p2=range[5] ?? p1
    startMin=clockMinuteOf(p1,range[2],range[3] ?? '',range[4] ?? '')
    endMin=clockMinuteOf(p2,range[6],range[7] ?? '',range[8] ?? '')
    if (startMin!==null && endMin!==null && endMin<=startMin && !range[5] && endMin+720<=1440) endMin+=720
  } else {
    const single=/(上午|早上|早晨|中午|下午|晚上|傍晚)?\s*(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)/g
    const found:number[]=[]
    let m:RegExpExecArray|null
    while ((m=single.exec(raw))!==null) {
      const v=clockMinuteOf(m[1] ?? '',m[2],m[3] ?? '',m[4] ?? '')
      if (v!==null) found.push(v)
    }
    if (found.length===1) startMin=found[0]
  }
  return {
    hint:{localDate:day,startMinute:startMin===1440?0:startMin,endMinute:endMin===1440?null:endMin,minutes:null,relativeDay:null},
    deadline:/截止|之前|前交|前提交|前完成|以前|ddl/i.test(raw)
  }
}

export function activatePending(i:Item,zone:string,now?:number):void {
  let h=i.pendingTime
  if (!h) return
  let isDeadline=false
  if (!h.localDate && now && !i.executionWindows?.length && !i.deadlineAt && !i.earliestStartAt) {
    const inferred=inferTextTiming(sourceTextOf(i),now,zone)
    if (inferred) {
      h=inferred.hint
      isDeadline=inferred.deadline
    }
  }
  if (isDeadline && h.localDate && !i.deadlineAt) {
    const dueMin=h.endMinute ?? h.startMinute ?? 23*60+59
    i.deadlineAt=iso(at(h.localDate,Math.min(dueMin,23*60+59),zone))
  } else if (!i.executionWindows?.length) {
    const window=pendingWindow(h,zone)
    if (window) i.executionWindows=[window]
  }
  if (!i.estimatedMinutes && h.minutes) i.estimatedMinutes=i.remainingMinutes=h.minutes
  i.pendingTime=null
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
