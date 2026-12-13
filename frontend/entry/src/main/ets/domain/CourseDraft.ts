import type { CourseException, CourseRule, Draft, Snapshot, UpsertCourseException } from './Contracts'
import { requireRule } from './Rules'
import { courseDay, iso, ms, weekday } from './Time'
import { localInput, parseTime } from './Views'

export interface ChangeForm {
  course:string
  rule:string
  original:string
  action:string
  start:string
  end:string
  place:string
  operation:string
  question:number
}

export function emptyChange():ChangeForm {
  return {course:'',rule:'',original:'',action:'MOVE',start:'',end:'',place:'',operation:'',question:-1}
}

export function rulesOn(s:Snapshot,course:string,day:string):CourseRule[] {
  return s.courseRules.filter(r=>{
    if (r.itemId!==course) return false
    if (!day || !/^\d{4}-\d\d-\d\d$/.test(day))return true
    const term=s.semesters.find(t=>t.id===r.semesterId)
    return term && weekday(day)===r.weekday && r.weeks.some(w=>courseDay(r,term,w)===day)
  })
}

export function changeForm(s:Snapshot,d:Draft,operation:string,question=-1):ChangeForm {
  const op=d.operations.find(o=>o.op==='UPSERT_COURSE_EXCEPTION' &&
    (o as UpsertCourseException).value.id===operation) as UpsertCourseException|undefined
  const clue=op?.value ?? d.ambiguities[question]?.courseChange
  requireRule(clue,'找不到需要核对的课程变更')
  const rule=op?s.courseRules.find(r=>r.id===op.value.ruleId):undefined
  const course=rule?.itemId ?? d.ambiguities[question]?.targetId
  requireRule(course && s.items.some(i=>i.id===course && i.kind==='COURSE'),'原课程不存在')
  const original=clue.originalLocalDate ?? ''
  const possible=rulesOn(s,course,original)
  return {course,original,action:clue.action,rule:rule?.id ?? (possible.length===1?possible[0].id:''),
    start:clue.startAt?localInput(ms(clue.startAt),s.preferences.timezone):'',
    end:clue.endAt?localInput(ms(clue.endAt),s.preferences.timezone):'',
    place:clue.location ?? '',operation,question}
}

export function changeClass(s:Snapshot,d:Draft,f:ChangeForm,uid:string,now:number):void {
  requireRule(f.original,'请填写原上课日期')
  const candidates=rulesOn(s,f.course,f.original)
  const rule=candidates.find(r=>r.id===f.rule) ?? (candidates.length===1?candidates[0]:undefined)
  requireRule(rule,'找不到对应上课位置，请核对日期、星期、节次和教学周')
  const start=f.action==='MOVE'?parseTime(f.start,s.preferences.timezone):null
  const end=f.action==='MOVE'?parseTime(f.end,s.preferences.timezone):null
  requireRule(f.action==='CANCEL' || start && end && start<end && end>now,'请填写有效的调课起止时间')
  const old=s.courseExceptions.find(e=>e.ruleId===rule.id && e.originalLocalDate===f.original)
  const op=d.operations.findIndex(o=>o.op==='UPSERT_COURSE_EXCEPTION' &&
    (o as UpsertCourseException).value.id===f.operation)
  requireRule(!f.operation || op>=0,'原课次变更已更新')
  if (op>=0)d.operations.splice(op,1)
  requireRule(!d.operations.some(o=>o.op==='UPSERT_COURSE_EXCEPTION' &&
    (o as UpsertCourseException).value.ruleId===rule.id &&
    (o as UpsertCourseException).value.originalLocalDate===f.original),'这次课已有变更，请编辑原有条目')
  const value:CourseException={id:old?.id ?? uid,originalLocalDate:f.original,ruleId:rule.id,action:f.action,
    startAt:start?iso(start):null,endAt:end?iso(end):null,location:start?f.place.trim()||null:null,
    revision:old?.revision ?? 1}
  d.operations.push({op:'UPSERT_COURSE_EXCEPTION',expectedRevision:old?.revision ?? null,value})
  if(f.question>=0) {
    requireRule(d.ambiguities[f.question]?.targetId===f.course,'预览已更新，请重新选择课次')
    d.ambiguities.splice(f.question,1)
  }
  d.plan=null
}
