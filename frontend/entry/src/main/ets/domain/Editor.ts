import type { Block, Item, Step, PendingCourse, Draft, UpsertStep } from './Contracts'
import type { State } from './State'
import { policy, newBlock } from './State'
import { draftItems,draftRules,draftSteps,draftBlocks,editDependencies } from './Draft'
import { removeStep } from './Lifecycle'
import { requireRule, pruneCourseExceptions } from './Rules'
import { bindSlot, previewTerms } from './Pending'
import { at, hm, iso, live, occupied, ms, inDay, MINUTE } from './Time'
import { parseTime,parseHM,localInput } from './Views'

export interface Fields {
  id:string
  stepId:string
  newStep:boolean
  kind:string
  ruleId:string
  title:string
  description:string
  priority:string
  location:string
  course:string
  lead:string
  duration:string
  remaining:string
  deadline:string
  earliest:string
  windows:string
  split:boolean
  min:string
  max:string
  preferred:string
  start:string
  end:string
  teacher:string
  weekday:string
  first:string
  last:string
  weeks:string
  term:string
  predecessors:string[]
}

export function blankFields():Fields {
  return {id:'',stepId:'',newStep:false,kind:'',ruleId:'',title:'',description:'',priority:'',location:'',course:'',
    lead:'',duration:'',remaining:'',deadline:'',earliest:'',windows:'',split:true,min:'',max:'',preferred:'',
    start:'',end:'',teacher:'',weekday:'',first:'',last:'',weeks:'',term:'',predecessors:[]}
}

export function setField(f:Fields,key:string,value:string):Fields {
  if (!(key in f) || typeof f[key as keyof Fields]!=='string') throw Error('编辑字段无效')
  const next={...f,[key]:value}
  if (key==='duration' && (f.remaining===f.duration || !f.remaining)) next.remaining=value
  return next
}

export function editData(state:State,itemId:string,child:string,newId:string,d?:Draft):Fields {
  const s=state.schedule,p=s.preferences
  const item=(d?draftItems(d):s.items).find(i=>i.id===itemId)
  requireRule(item,'未找到要编辑的事项')
  const f=blankFields()
  const step=(d?draftSteps(d,itemId):s.steps).find(x=>x.id===child && x.itemId===itemId)
  const adding=child==='addStep'
  const rules=d?draftRules(d,itemId):s.courseRules.filter(r=>r.itemId===itemId)
  const rule=rules.find(r=>r.id===child) ?? item.pendingCourses?.find(r=>r.id===child) ??
    rules[0] ?? item.pendingCourses?.[0]
  const b=(d?draftBlocks(d,itemId):s.blocks).find(x=>x.itemId===itemId && occupied(x))
  const x=step ?? item
  const session=adding?policy(p):x.sessionPolicy
  f.id=item.id
  f.kind=item.kind
  f.newStep=adding
  f.stepId=adding?newId:step?.id ?? ''
  f.ruleId=rule?.id ?? ''
  f.title=adding?'':x.title
  f.description=adding?'':x.description
  f.priority=String(item.prioritySource==='USER'?item.priority:item.importance ?? item.priority)
  f.location=rule?rule.location ?? '':item.location ?? ''
  f.course=item.relatedCourseId ?? ''
  f.lead=item.reminderMinutes==null?'':String(item.reminderMinutes)
  f.duration=adding?'':String(x.estimatedMinutes ?? '')
  f.remaining=adding?'':String(x.remainingMinutes ?? '')
  f.deadline=!adding && x.deadlineAt ? localInput(ms(x.deadlineAt),p.timezone):''
  f.earliest=!adding && x.earliestStartAt?localInput(ms(x.earliestStartAt),p.timezone):''
  f.windows=adding?'':(x.executionWindows ?? []).map(w=>localInput(ms(w.startAt),p.timezone)+' ~ '+
    localInput(ms(w.endAt),p.timezone)).join('\n')
  f.split=session.splittable
  f.min=String(session.minMinutes)
  f.max=String(session.maxMinutes)
  f.preferred=String(session.preferredMinutes)
  const hint=d?.ambiguities.find(a=>a.targetId===item.id && a.field==='endAt')?.proposedValue
  f.start=b?localInput(ms(b.startAt),p.timezone):hint && Number.isFinite(ms(hint))?localInput(ms(hint),p.timezone):''
  f.end=b?localInput(ms(b.endAt),p.timezone):''
  const partial=item.pendingTime
  if (partial) {
    f.start=[partial.localDate,partial.startMinute!==null?hm(partial.startMinute):''].filter(Boolean).join(' ')
    f.end=partial.endMinute!==null?hm(partial.endMinute):''
  }
  f.teacher=rule?.teacher ?? ''
  f.weekday=String(rule?.weekday ?? '')
  f.first=String(rule?.startPeriod ?? '')
  f.last=String(rule?.endPeriod ?? '')
  f.weeks=rule?.weeks.join(',') ?? ''
  const terms=previewTerms(s,d)
  f.term=rule?.semesterId || d?.calendar?.id || state.options.termId || terms[0]?.id || ''
  f.predecessors=(d?d.dependencies:s.dependencies).filter(e=>e.successorId===f.stepId).map(e=>e.predecessorId)
  return f
}

export function numberField(text:string,min:number,max:number,label:string):number {
  requireRule(/^-?\d+$/.test(text.trim()) && Number(text)>=min && Number(text)<=max,
    label+'应为 '+min+' 至 '+max+' 之间的整数')
  return Number(text)
}

export function parseWeeks(raw:string,limit:number):number[] {
  const values=new Set<number>()
  for (const value of raw.trim().split(/[,，、\s]+/)) {
    const pair=value.split(/[-–至]/)
    requireRule(pair.length<=2,'教学周格式无效')
    const first=numberField(pair[0],1,limit,'教学周')
    const last=pair.length===1?first:numberField(pair[1],first,limit,'截止教学周')
    for(let i=first;i<=last;i++) values.add(i)
  }
  return Array.from(values).sort((a,b)=>a-b)
}

function updateWork(x:Item|Step,f:Fields,zone:string):void {
  const unplanned='kind' in x && !!x.pendingTime
  const est=unplanned && !f.duration.trim()?null:numberField(f.duration,1,525600,'预计分钟')
  x.estimatedMinutes=est
  x.remainingMinutes=f.remaining.trim() && est?numberField(f.remaining,1,525600,'剩余分钟'):est
  x.deadlineAt=f.deadline.trim()?iso(parseTime(f.deadline,zone)):null
  x.earliestStartAt=f.earliest.trim()?iso(parseTime(f.earliest,zone)):null
  x.executionWindows=f.windows.trim()?f.windows.trim().split(/\n+/).map(line=>{
    const parts=line.split(/[~～]/)
    requireRule(parts.length===2,'每行用 ~ 分隔开始和结束时间')
    const a=parseTime(parts[0],zone),b=parseTime(parts[1],zone)
    requireRule(a<b,'可执行时间必须先开始后结束')
    return {startAt:iso(a),endAt:iso(b)}
  }):[]
  const min=numberField(f.min,1,1440,'最短时长')
  const max=numberField(f.max,min,1440,'最长时长')
  x.sessionPolicy={minMinutes:min,preferredMinutes:numberField(f.preferred,min,max,'理想时长'),maxMinutes:max,
    splittable:f.split}
}

export function splitMinutes(steps:Step[],value:number):void {
  if (!steps.length) return
  const used=steps.map(x=>Math.max(0,x.estimatedMinutes-x.remainingMinutes))
  const target=value-used.reduce((n,v)=>n+v,0)
  requireRule(target>=steps.length,'总用时不足以保留已完成进度和剩余步骤')
  const total=steps.reduce((v,x)=>v+Math.max(1,x.remainingMinutes),0)
  let left=target
  steps.forEach((step,i)=>{
    const n=i===steps.length-1?left:Math.max(1,Math.min(left-steps.length+i+1,Math.round(Math.max(1,step.remainingMinutes)*target/total)))
    step.estimatedMinutes=used[i]+n
    step.remainingMinutes=n
    left-=n
  })
}

function saveAppointment(blocks: Block[], item: Item, fields: Fields, newId: string,
  now: number, zone: string, draft?: Draft): void {
  const intervals = draft ? draftBlocks(draft, item.id) : blocks
  const old = intervals.find(block => block.itemId === item.id && occupied(block))
  const start = fields.start.trim()
  const end = fields.end.trim()
  const day = start.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? ''
  const clock = start.slice(day.length).trim()
  const from = clock ? parseHM(clock) : null
  const to = end && !end.includes('-') ? (end === '24:00' ? 1440 : parseHM(end)) : null
  const minutes = item.pendingTime?.minutes ?? null

  if (old) requireRule(day && from !== null, '请保留开始日期和时间')
  if (!day || from === null || (!end && !minutes)) {
    if (day) at(day, 0, zone)
    requireRule(!end || to !== null, '只需填写结束钟点，或补全开始时间')
    if (old && draft) {
      // Removing a new proposal must not allow a draft to delete an existing immutable block.
      requireRule(!blocks.some(b => b.itemId === item.id && occupied(b)), '请在事项详情中修改已有固定时段')
      draft.operations = draft.operations.filter(op =>
        !(op.op === 'UPSERT_BLOCK' && 'value' in op && op.value.id === old.id))
    } else if (old) {
      old.status = 'INVALIDATED'
    }
    item.pendingTime = {localDate:day || null, startMinute:from, endMinute:to,
      minutes:to === null ? minutes : null, relativeDay:day ? null : item.pendingTime?.relativeDay ?? null}
    return
  }
  const startAt = parseTime(start, zone)
  const endAt = to !== null ? at(to < from ? inDay(day, 1) : day, to, zone) :
    end ? parseTime(end, zone) : startAt + (minutes ?? 0) * MINUTE
  requireRule(startAt < endAt && (!draft || endAt > now), '请填写有效的起止时间')
  if (old) {
    old.startAt = iso(startAt)
    old.endAt = iso(endAt)
  } else {
    const block = newBlock(newId, item, startAt, endAt)
    if (draft) draft.operations.push({op:'UPSERT_BLOCK', value:block, expectedRevision:null})
    else blocks.push(block)
  }
  delete item.pendingTime
}

export function saveFields(state:State,f:Fields,newId:string,now:number,d?:Draft):void {
  const s=state.schedule,p=s.preferences
  const item=(d?draftItems(d):s.items).find(i=>i.id===f.id)
  requireRule(item && live(item.status),'事项已变化')
  requireRule(!f.stepId || f.title.trim().length>0,'请输入步骤名称')
  const steps=(d?draftSteps(d,f.id):s.steps.filter(t=>t.itemId===f.id)).filter(t=>t.status!=='CANCELLED')
  if (f.stepId) {
    let step=steps.find(x=>x.id===f.stepId)
    if (f.newStep) {
      requireRule(!step,'步骤已存在')
      step={id:f.stepId,itemId:item.id,title:f.title,description:f.description,estimatedMinutes:1,remainingMinutes:1,
        status:'PENDING',deadlineAt:null,sessionPolicy:policy(p),revision:1}
      if (d) d.operations.push({op:'UPSERT_STEP',value:step,expectedRevision:null})
      else s.steps.push(step)
      steps.push(step)
      if(!d) for (const b of s.blocks) {
        if (b.itemId===item.id && !b.stepId && occupied(b)) {
          requireRule(b.mobility==='MOVABLE','请先解除父任务时间锁定，再添加步骤')
          b.status='INVALIDATED'
        }
      }
    }
    requireRule(step && live(step.status),'已完成的步骤需先恢复')
    step.title=f.title.trim()
    step.description=f.description
    updateWork(step,f,p.timezone)
    if (d) editDependencies(d,f.stepId,f.predecessors)
    else {
      s.dependencies=s.dependencies.filter(e=>e.successorId!==f.stepId)
      for(const id of f.predecessors) s.dependencies.push({predecessorId:id,successorId:f.stepId})
    }
  } else {
    item.title=f.title.trim() || item.title
    item.description=f.description
    if(item.kind!=='COURSE' || (d?draftRules(d,item.id):s.courseRules.filter(r=>r.itemId===item.id)).length+
      (item.pendingCourses?.length ?? 0)<=1)item.location=f.location.trim() || null
    item.reminderMinutes=f.lead.trim()?numberField(f.lead,-1,43200,'提醒提前量'):null
    if (item.kind==='FIXED') {
      saveAppointment(s.blocks, item, f, newId, now, p.timezone, d)
    } else if (item.kind==='COURSE') {
      const term=previewTerms(s,d).find(t=>t.id===f.term)
      const r=(d?draftRules(d,item.id):s.courseRules).find(r=>r.id===f.ruleId && r.itemId===item.id)
      const original=item.pendingCourses?.find(v=>v.id===f.ruleId)
      const first=f.first.trim()?numberField(f.first,1,99,'开始节次'):null
      const last=f.last.trim()?numberField(f.last,first ?? 1,99,'结束节次'):first
      const slot:PendingCourse={id:r?.id ?? original?.id ?? newId,semesterId:f.term || null,teacher:f.teacher.trim()||null,
        weekday:f.weekday.trim()?numberField(f.weekday,1,7,'星期'):null,
        weeks:f.weeks.trim()?parseWeeks(f.weeks,53):[],startPeriod:first,endPeriod:last,
        location:f.location.trim()||null,parity:f.weeks.trim()?null:original?.parity ?? null}
      const rule=bindSlot(item.id,slot,term)
      if(rule) {
        if (r) Object.assign(r,rule,{revision:r.revision})
        else if (d) d.operations.push({op:'UPSERT_COURSE_RULE',value:rule,expectedRevision:null})
        else s.courseRules.push(rule)
        if(r && !d)pruneCourseExceptions(s,new Set([r.id]))
        if(original) item.pendingCourses=item.pendingCourses?.filter(p=>p.id!==original.id)
      } else {
        requireRule(!r,'该课次已有准确时间，请核对学期、上课周次和节次')
        if(original) Object.assign(original,slot)
        else item.pendingCourses=(item.pendingCourses ?? []).concat([slot])
      }
    } else {
      item.relatedCourseId=f.course || null
      const priority=numberField(f.priority,0,100,'重要程度')
      if (priority!==(item.prioritySource==='USER'?item.priority:item.importance ?? item.priority)) {
        item.prioritySource='USER'
        item.priority=priority
        item.importance=priority
      }
      const old=item.estimatedMinutes
      const before=item.remainingMinutes
      updateWork(item,f,p.timezone)
      if(item.pendingTime && (item.deadlineAt || item.earliestStartAt || item.executionWindows?.length)) {
        delete item.pendingTime
        if(!item.estimatedMinutes)item.estimatedMinutes=item.remainingMinutes=Math.min(30,p.preferredSessionMinutes)
      }
      if (steps.length && old!==item.estimatedMinutes) {
        const completed=steps.filter(x=>x.status==='COMPLETED').reduce((n,x)=>n+x.estimatedMinutes,0)
        splitMinutes(steps.filter(x=>live(x.status)),item.estimatedMinutes!-completed)
      } else if (steps.length && before!==item.remainingMinutes) {
        throw Error('请在各步骤中修改剩余用时')
      }
    }
  }
  if (steps.length) {
    item.estimatedMinutes=steps.reduce((n,x)=>n+x.estimatedMinutes,0)
    item.remainingMinutes=steps.reduce((n,x)=>n+(live(x.status)?x.remainingMinutes:0),0)
  }
  if (d) {
    d.ambiguities=d.ambiguities.filter(a=>a.targetId!==(f.stepId||f.id) || a.field==='duplicate')
  }
}

export function deletePart(state: State,f:Fields,now:number,d?:Draft):void {
  if (d) {
    const op=d.operations.find(o=>o.op==='UPSERT_STEP' && (o as UpsertStep).value.id===f.stepId)
    if(op?.expectedRevision!=null)d.operations.push({op:'DELETE_OBJECT',targetId:f.stepId,targetType:'STEP',
      expectedRevision:op.expectedRevision})
    d.operations=d.operations.filter(o=>!(o.op==='UPSERT_STEP' && (o as UpsertStep).value.id===f.stepId))
    d.dependencies=d.dependencies.filter(e=>e.predecessorId!==f.stepId && e.successorId!==f.stepId)
    const item=draftItems(d).find(i=>i.id===f.id)
    const steps=draftSteps(d,f.id)
    if (item && steps.length) {
      item.estimatedMinutes=steps.reduce((n,s)=>n+s.estimatedMinutes,0)
      item.remainingMinutes=steps.reduce((n,s)=>n+(live(s.status)?s.remainingMinutes:0),0)
    }
  } else {
    const step=state.schedule.steps.find(x=>x.id===f.stepId)
    requireRule(step,'步骤已移除')
    removeStep(state,step,now)
  }
}
