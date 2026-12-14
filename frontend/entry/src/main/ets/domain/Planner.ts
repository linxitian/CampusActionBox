import type {
  Snapshot, Item, Step, Block, PlanRequest, PlanResult, SessionPolicy, CreateBlock, MoveBlock,
  RemoveBlock, ScheduleOperation, Unscheduled
} from './Contracts'
import { copy, snapshot } from './State'
import type { Action, State } from './State'
import { iso, ms, MINUTE, live, at, dateKey, occupied } from './Time'
import { topo, requireRule } from './Rules'
import { equal } from './Changes'
import type { Span, DayWindows } from './Availability'
import { eligible, freeDays, minutes, padded, remaining, riskScore, span, subtract } from './Availability'

interface Window extends Span {
  day:number
}
interface Unit {
  key:string
  itemId:string
  stepId:string|null
  policy:SessionPolicy
  total:number
  need:number
  priority:number
  due:number
  mutable:boolean
  lockedConflict:boolean
  windows:Window[]
  kept:Span[]
  old:Block[]
  parents:string[]
}
interface Problem {
  request:PlanRequest
  units:Map<string,Unit>
  days:DayWindows[]
  movable:Block[]
  start:number
  end:number
  gap:number
}
type Allocation=Map<string,Span[]>

function key(item:string,step:string|null):string {return step ? 's'+step : 'i'+item}

function effectiveMax(policy:SessionPolicy,gap:number):number {
  return policy.splittable && gap===0 ? 1440 : policy.maxMinutes
}

function coalesceSpans(u:Unit,spans:Span[],gap:number):Span[] {
  const ordered=spans.slice().sort((a,b)=>a.start-b.start)
  if (!ordered.length || gap!==0 || !u.policy.splittable) return ordered
  const cap=effectiveMax(u.policy,gap)*MINUTE
  const merged:Span[]=[]
  for (const r of ordered) {
    const prev=merged.length ? merged[merged.length-1] : undefined
    if (prev && prev.end===r.start && r.end-prev.start<=cap &&
      u.windows.some(w=>w.start<=prev.start && r.end<=w.end)) {
      merged[merged.length-1]={start:prev.start,end:r.end}
    } else merged.push({start:r.start,end:r.end})
  }
  return merged
}

function problem(request:PlanRequest):Problem {
  const s=request.snapshot
  const start=Math.ceil(ms(s.now)/MINUTE)*MINUTE,end=Math.floor(ms(s.horizonEnd)/MINUTE)*MINUTE
  requireRule(request.baseRevision===s.revision,'日程已更新')
  requireRule(start<end && end-start<=43200*MINUTE,'规划时间范围不正确')
  const ids=new Set(request.affectedItemIds)
  const accepted=(id:string):boolean=>!ids.size || ids.has(id)
  const active=new Map(s.items.filter(i=>live(i.status) && !i.pendingTime && ['FLEXIBLE','PROJECT'].includes(i.kind)).map(i=>[i.id,i]))
  const movable=s.blocks.filter(b=>accepted(b.itemId) && active.has(b.itemId) && b.status==='ACTIVE' &&
    b.mobility==='MOVABLE' && ms(b.startAt)>ms(s.now) && ms(b.endAt)<=end)
  const omit=new Set(movable.map(b=>b.id))
  const days=freeDays(s,start,end,omit)
  const units=new Map<string,Unit>()
  const parentIds=new Set(s.steps.filter(x=>x.status!=='CANCELLED').map(x=>x.itemId))
  const steps=new Map(s.steps.map(x=>[x.id,x]))
  const order=topo(s)
  const successors=new Map<string,Set<string>>()
  for (const id of order.slice().reverse()) {
    const children=new Set<string>()
    for (const e of s.dependencies.filter(e=>e.predecessorId===id && live(steps.get(e.successorId)!.status))) {
      children.add(e.successorId)
      for (const next of successors.get(e.successorId) ?? []) children.add(next)
    }
    successors.set(id,children)
  }
  function add(i:Item,x?:Step):void {
    const stepId=x?.id ?? null
    const id=key(i.id,stepId)
    const work=x ?? i
    const budgets:Window[]=[]
    days.forEach((day,j)=>{
      for (const w of eligible(day.windows,i,x)) budgets.push({start:w.start,end:w.end,day:j})
    })
    const due=Math.min(i.deadlineAt?ms(i.deadlineAt):Infinity,x?.deadlineAt?ms(x.deadlineAt):Infinity)
    const kept:Span[]=[]
    const old:Block[]=[]
    let lockedConflict=false
    for (const b of s.blocks) {
      if (b.itemId!==i.id || b.stepId!==stepId || !occupied(b) || ms(b.endAt)<=ms(s.now)) continue
      if (omit.has(b.id)) old.push(b)
      else if (b.status==='BLOCKED') lockedConflict=true
      else kept.push(span(b))
    }
    const parents=x ? s.dependencies.filter(e=>e.successorId===x.id && steps.get(e.predecessorId)?.status!=='COMPLETED')
      .map(e=>key(i.id,e.predecessorId)) : []
    const total=remaining(work)
    const priority=riskScore(i,start,total,minutes(budgets),x?successors.get(x.id)?.size ?? 0:0)
    units.set(id,{key:id,itemId:i.id,stepId,policy:work.sessionPolicy,total,need:Math.max(0,total-minutes(kept)),
      priority,due,mutable:accepted(i.id),lockedConflict,windows:budgets,kept,old,parents})
  }
  for (const i of active.values()) if (!parentIds.has(i.id)) add(i)
  for (const id of order) {
    const x=steps.get(id)!
    if (live(x.status) && active.has(x.itemId)) add(active.get(x.itemId)!,x)
  }
  for (const b of movable) requireRule(units.has(key(b.itemId,b.stepId)),'已结束步骤或父任务有多余安排')
  return {request,units,days,movable,start,end,gap:s.preferences.breakMinutes}
}

function ready(p:Problem,u:Unit,slots:Allocation):number {
  let value=p.start
  for (const id of u.parents) {
    const parent=p.units.get(id)
    const placed=slots.get(id) ?? []
    if (!parent || !parent.total || minutes(placed)<parent.need) return Infinity
    for (const r of parent.kept.concat(placed)) value=Math.max(value,r.end)
  }
  return value
}

function check(p:Problem,slots:Allocation,checkParents=true):void {
  const budgets=p.days.map(d=>d.budget)
  const all:Span[]=[]
  for (const [id,booked] of slots) {
    const u=p.units.get(id)
    requireRule(u && u.mutable,'存在范围外的执行安排')
    const total=minutes(booked)
    requireRule(total<=u.need,'安排超过剩余用时')
    requireRule(u.policy.splittable || !booked.length ||
      (booked.length===1 && !u.kept.length && total===u.need),'这项工作需要一次完成')
    const ordered=booked.slice().sort((a,b)=>a.start-b.start)
    for (let j=0;j<ordered.length;j++) {
      const b=ordered[j]
      const length=(b.end-b.start)/MINUTE
      requireRule(b.start>=p.start && b.end<=p.end && length>0 && b.start%MINUTE===0 && b.end%MINUTE===0,
        '请使用未来的整分钟时段')
      requireRule(length<=effectiveMax(u.policy,p.gap) && (length>=u.policy.minMinutes ||
        j===ordered.length-1 && total===u.need && u.kept.every(k=>k.end<=b.start)), '单次用时不符合要求')
      const w=u.windows.find(w=>w.start<=b.start && b.end<=w.end)
      requireRule(w,'请避开已有安排、截止时间和休息时段')
      budgets[w.day]-=length
      requireRule(budgets[w.day]>=0,'已超过每日任务时长上限')
      all.push(b)
    }
  }
  all.sort((a,b)=>a.start-b.start)
  for (let i=1;i<all.length;i++) requireRule(all[i-1].end+p.gap*MINUTE<=all[i].start,'任务重叠或没有留够休息时间')
  if (checkParents) for (const u of p.units.values()) {
    if (!u.mutable || !u.parents.length) continue
    const after=ready(p,u,slots)
    for (const r of (slots.get(u.key) ?? []).concat(u.kept)) requireRule(r.start>=after,'前置步骤尚未完整安排')
  }
}

function unscheduled(p:Problem,slots:Allocation):Unscheduled[] {
  const out:Unscheduled[]=[]
  for (const u of p.units.values()) {
    const left=u.need-minutes(slots.get(u.key) ?? [])
    if (!u.mutable || (left===0 && u.total)) continue
    const reason=u.lockedConflict?'LOCK_CONFLICT':u.due<=p.start?'DEADLINE_PASSED':!u.total?'MISSING_DATA':
      ready(p,u,slots)===Infinity?'DEPENDENCY':!u.windows.length?'NO_WINDOW':
      p.days.reduce((t,d)=>t+d.budget,0)<u.need?'DAILY_LIMIT':u.due!==Infinity && u.due>p.end?'OUTSIDE_HORIZON':'NO_WINDOW'
    out.push({itemId:u.itemId,stepId:u.stepId,remainingMinutes:left,reason})
  }
  return out
}

function diff(p:Problem,data:Allocation):ScheduleOperation[] {
  const operations:ScheduleOperation[]=[]
  const taken=new Set(p.request.snapshot.blocks.map(b=>b.id))
  let ordinal=0
  for (const u of p.units.values()) {
    if (!u.mutable) continue
    const before=u.old.slice()
    const next=(data.get(u.key) ?? []).slice().sort((a,b)=>a.start-b.start)
    for (let j=next.length-1;j>=0;j--) {
      const r=next[j]
      const n=before.findIndex(b=>ms(b.startAt)===r.start && ms(b.endAt)===r.end)
      if (n!==-1) {
        before.splice(n,1)
        next.splice(j,1)
      }
    }
    for (const r of next) {
      const b=before.shift()
      if (b) operations.push({op:'MOVE_BLOCK',blockId:b.id,expectedRevision:b.revision,startAt:iso(r.start),endAt:iso(r.end)})
      else {
        let id:string
        do {id=p.request.requestId.slice(0,100)+'-local-'+ordinal++} while (taken.has(id))
        taken.add(id)
        operations.push({op:'CREATE_BLOCK',block:{id,itemId:u.itemId,stepId:u.stepId,startAt:iso(r.start),
          endAt:iso(r.end),mobility:'MOVABLE',source:'AI',status:'ACTIVE',revision:1}})
      }
    }
    for (const b of before) operations.push({op:'REMOVE_BLOCK',blockId:b.id,expectedRevision:b.revision})
  }
  return operations
}

function lockLimits(p:Problem):Map<string,number> {
  const limits=new Map<string,number>()
  for(const u of Array.from(p.units.values()).reverse()) {
    if(!u.mutable)continue
    const before=Math.min((limits.get(u.key) ?? Infinity)-u.need*MINUTE,
      ...u.kept.map(r=>r.start))
    if(before!==Infinity) for(const parent of u.parents)
      limits.set(parent,Math.min(limits.get(parent) ?? Infinity,before))
  }
  return limits
}

function greedy(p:Problem,preserve=p.request.snapshot.preferences.preserveExistingPlans):Allocation {
  const limits=lockLimits(p)
  const data:Allocation=new Map()
  const budgets=p.days.map(d=>d.budget)
  const busy:Span[]=[]
  function reserve(u:Unit,r:Span,w:Window):void {
    const list=data.get(u.key) ?? []
    list.push(r)
    data.set(u.key,list)
    budgets[w.day]-=minutes([r])
    busy.push(padded(r,p.gap))
  }
  function replaceBusy(old:Span,next:Span):void {
    const index=busy.findIndex(r=>r.start===old.start && r.end===old.end)
    if (index>=0) busy[index]=next
    else busy.push(next)
  }
  function extendExisting(u:Unit,existing:Span[],after:number,limit:number,need:number):number {
    if (!existing.length || need<=0) return need
    const cap=effectiveMax(u.policy,p.gap)
    existing.sort((a,b)=>a.start-b.start)
    for (let i=0;i<existing.length && need>0;i++) {
      const cur=existing[i]
      const w=u.windows.find(v=>v.start<=cur.start && cur.end<=v.end)
      if (!w || !budgets[w.day]) continue
      const hi=Math.min(w.end,limit),lo=Math.max(w.start,after)
      const own=padded(cur,p.gap)
      let dropped=false
      const others=busy.filter(r=>{
        if (!dropped && r.start===own.start && r.end===own.end) {dropped=true;return false}
        return true
      })
      let left=cur.start,right=cur.end
      const used=():number=>Math.round((right-left)/MINUTE)
      if (right<hi && budgets[w.day]>0 && cap-used()>0) {
        const freeAfter=subtract([{start:right,end:hi}],others)
        if (freeAfter.length && freeAfter[0].start===right) {
          const add=Math.min(Math.floor((freeAfter[0].end-right)/MINUTE),budgets[w.day],cap-used(),need)
          if (add>0) {
            right+=add*MINUTE
            budgets[w.day]-=add
            need-=add
          }
        }
      }
      if (need>0 && left>lo && budgets[w.day]>0 && cap-used()>0) {
        const freeBefore=subtract([{start:lo,end:left}],others)
        const tail=freeBefore.length ? freeBefore[freeBefore.length-1] : undefined
        if (tail && tail.end===left) {
          const add=Math.min(Math.floor((left-tail.start)/MINUTE),budgets[w.day],cap-used(),need)
          if (add>0) {
            left-=add*MINUTE
            budgets[w.day]-=add
            need-=add
          }
        }
      }
      if (left!==cur.start || right!==cur.end) {
        existing[i]={start:left,end:right}
        replaceBusy(own,padded(existing[i],p.gap))
      }
    }
    if (p.gap===0 && u.policy.splittable) data.set(u.key,coalesceSpans(u,existing,p.gap))
    return need
  }
  for (const u of p.units.values()) {
    if (!preserve || !u.mutable || !u.old.length) continue
    const prior=coalesceSpans(u,u.old.map(span),p.gap)
    if (prior.some(r=>r.start<ready(p,u,data) || r.end>(limits.get(u.key) ?? Infinity))) continue
    const attempt=new Map(data)
    attempt.set(u.key,prior)
    try {
      check(p,attempt,false)
      for (const r of prior) reserve(u,r,u.windows.find(w=>w.start<=r.start && r.end<=w.end)!)
    } catch (_) {
      // Unusable old plan is left out. Only a fully validated replacement can be committed.
    }
  }
  const pending=new Set(Array.from(p.units.values()).filter(u=>u.mutable).map(u=>u.key))
  while (pending.size) {
    const candidates=Array.from(pending).map(id=>p.units.get(id)!).filter(u=>u.parents.every(id=>!pending.has(id)))
    candidates.sort((a,b)=>(limits.get(a.key) ?? Infinity)-(limits.get(b.key) ?? Infinity) || b.priority-a.priority || a.due-b.due || a.key.localeCompare(b.key))
    if (!candidates.length) break
    const u=candidates[0]
    pending.delete(u.key)
    const after=ready(p,u,data)
    const pol=u.policy
    const cap=effectiveMax(pol,p.gap)
    if (!pol.splittable && (u.kept.length || u.need>cap)) continue
    let need=u.need-minutes(data.get(u.key) ?? [])
    need=extendExisting(u,data.get(u.key) ?? [],after,limits.get(u.key) ?? Infinity,need)
    while (need>0) {
      let best:{r:Span;w:Window;score:number} | undefined
      for (const w of u.windows) {
        const end=Math.min(w.end,limits.get(u.key) ?? Infinity)
        if (end<=Math.max(w.start,after) || !budgets[w.day]) continue
        const ranges=subtract([{start:Math.max(w.start,after),end}],busy)
        const d=p.days[w.day],tz=p.request.snapshot.preferences.timezone
        const prefs=d.preferred.map(q=>({start:at(d.date,q.startMinute,tz),end:at(d.date,q.endMinute,tz),weight:q.weight}))
        for (const piece of ranges) {
          const first=Math.ceil(piece.start/MINUTE)*MINUTE
          const starts=new Set([first,...prefs.map(q=>q.start).filter(a=>a>first && a<piece.end)])
          for (const start of starts) {
            const max=Math.min(Math.floor((piece.end-start)/MINUTE),budgets[w.day],cap,need)
            if (max<Math.min(pol.minMinutes,need) || !pol.splittable && max<need) continue
            if (max<pol.minMinutes && (data.get(u.key) ?? []).concat(u.kept).some(v=>v.end>start)) continue
            const target=(pol.splittable && p.gap===0) || need>=2*pol.preferredMinutes ? cap : pol.preferredMinutes
            let length=max>=need ? need : Math.min(max,target)
            if (need>length && need-length<pol.minMinutes && length>=2*pol.minMinutes) length=need-pol.minMinutes
            const r={start,end:start+length*MINUTE}
            const preferred=prefs.filter(q=>q.start<=start && q.end>=r.end)
              .reduce((n,q)=>Math.max(n,q.weight),0)
            const score=(start-p.start)/MINUTE-(limits.has(u.key)?0:15*preferred)+(length<need && need<=cap ? 3600:0)
            if (!best || score<best.score || score===best.score && start<best.r.start) best={r,w,score}
          }
        }
      }
      if (!best) break
      reserve(u,best.r,best.w)
      need-=minutes([best.r])
    }
    const placed=data.get(u.key)
    if (placed && placed.length && p.gap===0 && pol.splittable) data.set(u.key,coalesceSpans(u,placed,p.gap))
  }
  return data
}

export function offline(request:PlanRequest):PlanResult {
  const p=problem(request)
  let data=greedy(p)
  // Preserve valid sessions unless releasing them improves coverage without
  // sacrificing another unit. The second pass is never applied unvalidated.
  if(request.snapshot.preferences.preserveExistingPlans && p.movable.length && unscheduled(p,data).length) {
    const trial=greedy(p,false)
    try {
      check(p,trial)
      const gains=Array.from(p.units.keys()).map(id=>minutes(trial.get(id) ?? [])-minutes(data.get(id) ?? []))
      if(gains.every(n=>n>=0) && gains.some(n=>n>0))data=trial
    } catch(_) {}
  }
  const base={requestId:request.requestId,baseRevision:request.baseRevision}
  try {
    check(p,data)
    const operations=diff(p,data)
    const pending=unscheduled(p,data)
    return {...base,solverStatus:'FALLBACK',operations,unscheduled:pending,
      replanMode:'DEVICE',explanation:'依据本机课表和作息调整了 '+operations.length+' 个时段，'+pending.length+' 项尚需安排。',warnings:[]}
  } catch (_) {
    return {...base,solverStatus:'UNKNOWN',operations:[],unscheduled:unscheduled(p,new Map()),
      replanMode:'DEVICE',explanation:'当前条件下无法生成可用方案，已保留原安排。',warnings:['请核对锁定时段和前置依赖']}
  }
}

// Validate the final state, not just changed intervals. Mutations are applied to copies only.
export function validatePlan(request:PlanRequest,result:PlanResult):Block[] {
  requireRule(result.requestId===request.requestId && result.baseRevision===request.baseRevision,'方案版本已过期')
  requireRule(['OPTIMAL','FEASIBLE','FALLBACK'].includes(result.solverStatus),'没有可应用的计划')
  const p=problem(request)
  const current=new Map(p.movable.map(b=>[b.id,copy(b)]))
  const all=new Set(request.snapshot.blocks.map(b=>b.id))
  const touched=new Set<string>()
  for (const op of result.operations) {
    const id=op.op==='CREATE_BLOCK'?(op as CreateBlock).block.id:(op as RemoveBlock).blockId
    requireRule(!touched.has(id) && id.length>0 && id.length<=128,'方案含有重复或无效标识')
    touched.add(id)
    if (op.op==='CREATE_BLOCK') {
      const b=(op as CreateBlock).block
      requireRule(!all.has(id) && b.mobility==='MOVABLE' && b.status==='ACTIVE' && b.source==='AI' && b.revision===1,
        '禁止创建或替换受保护的时段')
      current.set(id,copy(b))
    } else {
      const b=current.get(id)
      requireRule(b && (op as MoveBlock).expectedRevision===b.revision,'时间已更改或不能移动')
      if (op.op==='REMOVE_BLOCK') b.status='INVALIDATED'
      else {
        requireRule(op.op==='MOVE_BLOCK','未知排程操作')
        b.startAt=(op as MoveBlock).startAt
        b.endAt=(op as MoveBlock).endAt
      }
    }
  }
  const slots:Allocation=new Map()
  for (const b of current.values()) {
    if (b.status!=='ACTIVE') continue
    const k=key(b.itemId,b.stepId)
    const u=p.units.get(k)
    requireRule(u && u.itemId===b.itemId && u.stepId===b.stepId,'时间块关联对象无效')
    slots.set(k,(slots.get(k) ?? []).concat(span(b)))
  }
  check(p,slots)
  const expected=unscheduled(p,slots)
  requireRule(expected.length===result.unscheduled.length && expected.every(x=>result.unscheduled.some(y=>
    x.itemId===y.itemId && x.stepId===y.stepId && x.remainingMinutes===y.remainingMinutes)), '未安排工作量不一致')
  return Array.from(current.values()).filter(b=>touched.has(b.id))
}

// Reconnecting is not a reason to reshuffle a legal local plan. Compare the
// actual incumbent in this same horizon/scope, not an unrelated lastPlan.
export function improvesExisting(request:PlanRequest,result:PlanResult):boolean {
  const p=problem(request)
  const prior:Allocation=new Map()
  const current=new Map(p.movable.map(b=>[b.id,b]))
  for(const u of p.units.values())if(u.mutable && u.old.length)prior.set(u.key,u.old.map(span))
  try {check(p,prior)}catch(_){return true}
  for(const b of validatePlan(request,result)) {
    if(b.status==='ACTIVE')current.set(b.id,b)
    else current.delete(b.id)
  }
  const next:Allocation=new Map()
  for(const b of current.values()) {
    const id=key(b.itemId,b.stepId)
    next.set(id,(next.get(id) ?? []).concat(span(b)))
  }
  let more=false
  for(const u of p.units.values()) {
    const old=minutes(prior.get(u.key) ?? [])
    const value=minutes(next.get(u.key) ?? [])
    if(value<old)return false
    if(value>old)more=true
  }
  if(more)return true
  if(request.snapshot.preferences.preserveExistingPlans)return false
  const zone=request.snapshot.preferences.timezone
  function quality(data:Allocation):number {
    let score=0
    for(const ranges of data.values())for(const r of ranges) {
      const d=p.days.find(day=>day.date===dateKey(r.start,zone))
      const pref=d?.preferred.filter(q=>at(d.date,q.startMinute,zone)<=r.start && at(d.date,q.endMinute,zone)>=r.end)
        .reduce((best,q)=>Math.max(best,q.weight),0) ?? 0
      score+=pref-150
    }
    return score
  }
  return quality(next)>quality(prior)
}

export function applyPlan(state:State,request:PlanRequest,result:PlanResult,now:number):void {
  requireRule(state.schedule.revision===request.baseRevision,'当前日程已变化')
  const current=copy(request)
  current.snapshot.now=iso(Math.max(ms(request.snapshot.now),now))
  const updates=validatePlan(current,result)
  for (const b of updates) {
    const index=state.schedule.blocks.findIndex(v=>v.id===b.id)
    if (index>=0) {
      const prev=request.snapshot.blocks.find(v=>v.id===b.id)
      requireRule(prev && prev.revision===state.schedule.blocks[index].revision && prev.mobility==='MOVABLE','执行时段已更改')
      state.schedule.blocks[index]=b
    } else state.schedule.blocks.push(b)
  }
  state.lastPlan=copy(result)
}

// A lock changes mobility, never the legality of the user's chosen time. Check it
// before it becomes an exclusion in the planner, including dates beyond 30 days.
export function checkManualSlot(s:Snapshot,block:Block,now:number):void {
  const item=s.items.find(i=>i.id===block.itemId)
  const step=s.steps.find(v=>v.id===block.stepId)
  requireRule(item && live(item.status) && item.kind!=='FIXED' && item.kind!=='COURSE','请核对事项状态')
  requireRule(!block.stepId || step && live(step.status) && step.itemId===item.id,'所属步骤已变化')
  requireRule(step || !s.steps.some(v=>v.itemId===item.id && v.status!=='CANCELLED'),'请选择要执行的步骤')
  const start=ms(block.startAt),end=ms(block.endAt)
  const day=dateKey(start,s.preferences.timezone)
  requireRule(start>=now && start<end && start%MINUTE===0 && end%MINUTE===0,'请使用未来的整分钟时段')
  requireRule(day===dateKey(end-1,s.preferences.timezone),'任务时段不能跨越午夜，请分开安排')
  const first=Math.max(now,at(day,0,s.preferences.timezone)),last=at(day,1440,s.preferences.timezone)
  const d=freeDays(s,first,last,new Set([block.id]))[0]
  const length=(end-start)/MINUTE
  requireRule(d && eligible(d.windows,item,step).some(w=>w.start<=start && w.end>=end),
    '请避开已有安排、截止时间和休息时段')
  requireRule(d.budget>=length,'已超过每日任务时长上限')
  const valid=s.blocks.filter(b=>b.itemId===item.id && b.status==='ACTIVE' && ms(b.endAt)>now)
  const siblings=valid.filter(b=>b.stepId===block.stepId)
  const total=(blocks:Block[]):number=>blocks.reduce((n,b)=>n+Math.ceil((ms(b.endAt)-ms(b.startAt))/MINUTE),0)
  const amount=total(siblings)
  const limit=remaining(step ?? item)
  requireRule(amount<=limit,'安排超过剩余用时')
  const pol=(step ?? item).sessionPolicy
  requireRule(pol.splittable || (siblings.length===1 && amount===limit),'这项工作需要一次完成')
  requireRule(length<=effectiveMax(pol,s.preferences.breakMinutes) && (length>=pol.minMinutes ||
    (amount===limit && siblings.every(b=>ms(b.endAt)<=end))),'单次用时不符合要求')
  if (step) for(const edge of s.dependencies) {
    if (edge.successorId===step.id) {
      const pred=s.steps.find(x=>x.id===edge.predecessorId)
      const plan=valid.filter(b=>b.stepId===pred?.id)
      requireRule(pred && (pred.status==='COMPLETED' || (total(plan)>=remaining(pred) &&
        plan.every(b=>ms(b.endAt)<=start))),'请先完整安排前置步骤')
    }
    if (edge.predecessorId===step.id) {
      requireRule(!valid.some(b=>b.stepId===edge.successorId && b.mobility==='LOCKED' &&
        (ms(b.startAt)<end || amount<limit)),'调整会影响已锁定的后续步骤')
    }
  }
}

// A broken chain must not invalidate every later replan. Probe the remaining
// gaps before a lock, retaining its time and identity even when it is blocked.
export function brokenLocks(state:State,now:number):string[] {
  const s=state.schedule
  if(!s.dependencies.length)return []
  const locks=s.blocks.filter(b=>b.stepId && b.status==='ACTIVE' && b.mobility==='LOCKED' &&
    ms(b.endAt)>now && ms(b.startAt)<=now+30*1440*MINUTE)
  if(!locks.length)return []
  const affected=Array.from(new Set(locks.map(b=>b.itemId)))
  const current=snapshot(state,now,30)
  const p=problem({snapshot:current,requestId:'lock-check',baseRevision:s.revision,reason:'ITEM_CHANGED',affectedItemIds:affected})
  const old:Allocation=new Map()
  for(const u of p.units.values())old.set(u.key,u.old.map(span))
  function conflicts(data:Allocation):string[] {
    const invalid=new Set<string>()
    const ids:string[]=[]
    for (const u of p.units.values()) {
      if(!u.mutable || !u.parents.length)continue
      const after=u.parents.some(id=>invalid.has(id))?Infinity:ready(p,u,data)
      if (after===Infinity || u.kept.concat(data.get(u.key) ?? []).some(r=>r.start<after)) {
        invalid.add(u.key)
        for(const b of locks)if(b.stepId===u.stepId && ms(b.startAt)<after)ids.push(b.id)
      }
    }
    return ids
  }
  if(!conflicts(old).length)return []
  const blocked=conflicts(greedy(p))
  if(!blocked.length || !s.preferences.preserveExistingPlans)return blocked
  const expanded=conflicts(greedy(p,false))
  return expanded.length<blocked.length?expanded:blocked
}

export function repairAfterCommand(before:State,state:State,action:Action):void {
  if (action.plan) return
  const s=snapshot(state,action.at,30)
  if (!s.blocks.some(b=>b.mobility==='MOVABLE')) return
  const p=problem({snapshot:s,reason:'ITEM_CHANGED',baseRevision:s.revision,requestId:action.id,affectedItemIds:[]})
  const keep:Allocation=new Map()
  const current=new Map(state.schedule.blocks.map(b=>[b.id,b]))
  const prior=new Map(before.schedule.blocks.map(b=>[b.id,b]))
  for (const u of p.units.values()) {
    if (!u.old.length) continue
    const ranges=u.old.map(span)
    keep.set(u.key,ranges)
    try {
      check(p,keep,false)
      requireRule(ranges.every(r=>r.start>=ready(p,u,keep)),'请先安排前置步骤')
    } catch (e) {
      keep.delete(u.key)
      for (const b of u.old) {
        if ((action.type==='MOVE' || action.type==='PLACE') && !equal(prior.get(b.id),b)) throw e
        current.get(b.id)!.status='INVALIDATED'
      }
      action.affected=Array.from(new Set((action.affected ?? []).concat(u.itemId)))
    }
  }
}
