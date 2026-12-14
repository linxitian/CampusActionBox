import type { PlanRequest, PlanResult, Unscheduled } from './Contracts'
import { validatePlan } from './Planner'
import { ms, iso, DAY, live } from './Time'
import { copy } from './State'

export type Solver=(request:PlanRequest)=>Promise<PlanResult>

export interface Solution {
  request:PlanRequest
  result:PlanResult
  fallback:boolean
}

export async function solveChecked(request:PlanRequest,online:Solver,local:Solver,offline=false):Promise<Solution> {
  if (!offline) {
    try {
      const result=await online(request)
      validatePlan(request,result)
      return {request,result,fallback:false}
    } catch (_) {
      // Never apply an expired or malformed server diff. Both paths are independently checked.
    }
  }
  const result=await local(request)
  validatePlan(request,result)
  return {request,result,fallback:true}
}

function canExtend(request:PlanRequest,row:Unscheduled):boolean {
  if (!row.remainingMinutes || ['LOCK_CONFLICT','MISSING_DATA','DEADLINE_PASSED'].includes(row.reason)) return false
  const s=request.snapshot
  const item=s.items.find(x=>x.id===row.itemId)
  const step=s.steps.find(x=>x.id===row.stepId)
  const edge=ms(s.horizonEnd),limit=ms(s.now)+30*DAY
  if (!item || !live(item.status) || edge>=limit) return false
  for (const unit of [item,step]) {
    if (!unit) continue
    if (unit.deadlineAt && ms(unit.deadlineAt)<=edge || unit.earliestStartAt && ms(unit.earliestStartAt)>=limit) return false
    if (unit.executionWindows?.length && !unit.executionWindows.some(w=>ms(w.endAt)>edge && ms(w.startAt)<limit)) return false
  }
  const policy=(step ?? item).sessionPolicy
  return policy.splittable || row.remainingMinutes<=policy.maxMinutes
}

export function betterCoverage(base:PlanResult,next:PlanResult):boolean {
  const key=(r:Unscheduled):string=>JSON.stringify([r.itemId,r.stepId])
  const prior=new Map(base.unscheduled.map(r=>[key(r),r.remainingMinutes]))
  const after=new Map(next.unscheduled.map(r=>[key(r),r.remainingMinutes]))
  if (next.unscheduled.some(r=>!prior.has(key(r)) || r.remainingMinutes>prior.get(key(r))!)) return false
  return base.unscheduled.some(r=>(after.get(key(r)) ?? 0)<r.remainingMinutes)
}

// One focused solve first. A broader result is only usable if it improves at least
// one incomplete unit and never creates or worsens another deficit.
export async function improve(first:Solution,online:Solver,local:Solver,uid:()=>string,
  current:()=>boolean=()=>true,excluded:string[]=[]):Promise<Solution> {
  let best=first
  const s=first.request.snapshot
  const remaining=first.result.unscheduled.filter(r=>r.remainingMinutes>0 &&
    !['LOCK_CONFLICT','DEADLINE_PASSED','MISSING_DATA'].includes(r.reason))
  if (!remaining.length || !current())return best
  const candidates:PlanRequest[]=[]
  const broader=first.request.affectedItemIds.length && s.blocks.some(b=>b.status==='ACTIVE' &&
    b.mobility==='MOVABLE' && ms(b.startAt)>=ms(s.now) && ms(b.endAt)<=ms(s.horizonEnd) &&
    !first.request.affectedItemIds.includes(b.itemId) && !excluded.includes(b.itemId))
  if (broader) {
    const req=copy(first.request)
    req.requestId=uid()
    req.affectedItemIds=excluded.length?s.items.filter(i=>live(i.status) && !i.pendingTime &&
      ['FLEXIBLE','PROJECT'].includes(i.kind) && !excluded.includes(i.id)).map(i=>i.id):[]
    if(!excluded.length || req.affectedItemIds.length)candidates.push(req)
  }
  if (remaining.some(r=>canExtend(first.request,r))) {
    const req=copy(first.request)
    req.requestId=uid()
    req.snapshot.horizonEnd=iso(ms(s.now)+30*DAY)
    candidates.push(req)
  }
  let offline=first.fallback
  for (const req of candidates) {
    if (!current() || !best.result.unscheduled.some(r=>r.remainingMinutes>0)) break
    try {
      const candidate=await solveChecked(req,online,local,offline)
      offline=candidate.fallback
      if (betterCoverage(best.result,candidate.result)) {
        candidate.result.horizonDays=Math.round((ms(req.snapshot.horizonEnd)-ms(s.now))/DAY)
        best=candidate
      }
    } catch (_) {
      // Keep the first fully checked plan if the optional wider query is not available.
    }
  }
  return best
}
