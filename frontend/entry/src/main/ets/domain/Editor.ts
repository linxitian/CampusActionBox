import type { Item, Step, CourseRule, Draft, UpsertStep } from './Contracts'
import type { State } from './State'
import { policy, newBlock } from './State'
import { draftItems,draftRules,draftSteps,draftBlocks,editDependencies } from './Draft'
import { removeStep } from './Lifecycle'
import { requireRule } from './Rules'
import { iso, live, occupied, ms } from './Time'
import { parseTime,localInput } from './Views'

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
  const rule=rules.find(r=>r.id===child) ?? rules[0]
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
  f.location=rule?.location ?? item.location ?? ''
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
  f.start=b?localInput(ms(b.startAt),p.timezone):hint?localInput(ms(hint),p.timezone):''
  f.end=b?localInput(ms(b.endAt),p.timezone):''
  f.teacher=rule?.teacher ?? ''
  f.weekday=String(rule?.weekday ?? '')
  f.first=String(rule?.startPeriod ?? '')
  f.last=String(rule?.endPeriod ?? '')
  f.weeks=rule?.weeks.join(',') ?? ''
  f.term=s.semesters.find(t=>t.id===rule?.semesterId)?.id || state.options.termId || s.semesters[0]?.id || ''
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
  const est=numberField(f.duration,1,525600,'预计分钟')
  x.estimatedMinutes=est
  x.remainingMinutes=f.remaining.trim()?numberField(f.remaining,1,525600,'剩余分钟'):est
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
  requireRule(value>=steps.length,'总用时不能小于步骤数')
  const total=steps.reduce((v,x)=>v+x.estimatedMinutes,0)
  let left=value
  steps.forEach((step,i)=>{
    const minutes=i===steps.length-1?left:Math.max(1,Math.min(left-steps.length+i+1,Math.round(step.estimatedMinutes*value/total)))
    step.estimatedMinutes=minutes
    step.remainingMinutes=minutes
    left-=minutes
  })
}

export function saveFields(state:State,f:Fields,newId:string,now:number,d?:Draft):void {
  const s=state.schedule,p=s.preferences
  const item=(d?draftItems(d):s.items).find(i=>i.id===f.id)
  requireRule(item && live(item.status),'事项已变化')
  requireRule(f.title.trim().length>0,'请输入名称')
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
    item.title=f.title.trim()
    item.description=f.description
    item.location=f.location.trim() || null
    item.reminderMinutes=f.lead.trim()?numberField(f.lead,-1,43200,'提醒提前量'):null
    if (item.kind==='FIXED') {
      const a=parseTime(f.start,p.timezone),z=parseTime(f.end,p.timezone)
      requireRule(a<z && (!d || z>now),'请填写有效的起止时间')
      const old=(d?draftBlocks(d,item.id):s.blocks).find(b=>b.itemId===item.id && occupied(b))
      if (old) {old.startAt=iso(a);old.endAt=iso(z)}
      else {
        const b=newBlock(newId,item,a,z)
        if (d) d.operations.push({op:'UPSERT_BLOCK',value:b,expectedRevision:null})
        else s.blocks.push(b)
      }
    } else if (item.kind==='COURSE') {
      const term=s.semesters.find(t=>t.id===f.term)
      requireRule(term,'请先在设置中维护学期与节次')
      const first=numberField(f.first,1,99,'开始节次')
      const last=numberField(f.last,first,99,'结束节次')
      const r=(d?draftRules(d,item.id):s.courseRules).find(r=>r.id===f.ruleId)
      const rule:CourseRule={id:r?.id ?? newId,itemId:item.id,semesterId:term.id,teacher:f.teacher.trim()||null,
        weekday:numberField(f.weekday,1,7,'星期'),weeks:parseWeeks(f.weeks,term.weekCount),startPeriod:first,
        endPeriod:last,location:item.location,revision:r?.revision ?? 1}
      if (r) Object.assign(r,rule)
      else if (d) d.operations.push({op:'UPSERT_COURSE_RULE',value:rule,expectedRevision:null})
      else s.courseRules.push(rule)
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
    d.operations=d.operations.filter(o=>!(o.op==='UPSERT_STEP' && (o as UpsertStep).value.id===f.stepId))
    d.dependencies=d.dependencies.filter(e=>e.predecessorId!==f.stepId && e.successorId!==f.stepId)
    const item=draftItems(d).find(i=>i.id===f.id)
    const steps=draftSteps(d,f.id)
    if (item && steps.length) item.estimatedMinutes=item.remainingMinutes=steps.reduce((n,s)=>n+s.estimatedMinutes,0)
  } else {
    const step=state.schedule.steps.find(x=>x.id===f.stepId)
    requireRule(step,'步骤已移除')
    removeStep(state,step,now)
  }
}
