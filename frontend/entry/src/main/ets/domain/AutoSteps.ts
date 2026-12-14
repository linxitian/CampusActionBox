import type { Draft, Item, Snapshot, BreakdownResult } from './Contracts'
import {draftItems,draftSteps} from './Draft'
import {copy} from './State'
import {ms,occupied} from './Time'
import {requireRule} from './Rules'

export type Breakdown=(item:Item)=>Promise<BreakdownResult>

export function canSplit(s:Snapshot,d:Draft,i:Item,now:number):boolean {
  if(i.status!=='PENDING' || i.pendingTime || !['PROJECT','FLEXIBLE'].includes(i.kind))return false
  if(i.remainingMinutes!==i.estimatedMinutes || i.remainingMinutes===0)return false
  if(draftSteps(d,i.id).length || s.steps.some(x=>x.itemId===i.id && x.status!=='CANCELLED'))return false
  if (s.blocks.some(b=>b.itemId===i.id && occupied(b) && ms(b.endAt)>now &&
    (b.mobility!=='MOVABLE' || ms(b.startAt)<now)))return false
  return true
}

export function addBreakdown(s:Snapshot,d:Draft,i:Item,result:BreakdownResult,now:number):number {
  requireRule(canSplit(s,d,i,now),'步骤或安排已变化，未替换已有内容')
  const steps=copy(result.steps)
  if(!steps.length)return 0
  const ids=new Set(steps.map(x=>x.id))
  const existing=new Set(s.steps.map(x=>x.id).concat(draftItems(d).flatMap(v=>draftSteps(d,v.id).map(x=>x.id))))
  requireRule(steps.length<=30 && ids.size===steps.length &&
    steps.every(x=>x.itemId===i.id && !existing.has(x.id) && x.status==='PENDING' && x.revision===1 &&
      x.title.trim() && x.remainingMinutes===x.estimatedMinutes && x.remainingMinutes>0),'步骤回复不完整')
  const links=new Set<string>()
  for(const e of result.dependencies) {
    const pair=JSON.stringify([e.predecessorId,e.successorId])
    requireRule(ids.has(e.predecessorId) && ids.has(e.successorId) && !links.has(pair),'步骤依赖超出所属任务')
    links.add(pair)
  }
  const todo=new Set(ids)
  while(todo.size) {
    const ready=Array.from(todo).filter(id=>!result.dependencies.some(e=>e.successorId===id && todo.has(e.predecessorId)))
    requireRule(ready.length,'步骤存在循环依赖')
    ready.forEach(id=>todo.delete(id))
  }
  const n=steps.reduce((total,x)=>total+x.estimatedMinutes,0)
  requireRule(n>0 && n<=525600 && (!i.estimatedMinutes || n===i.estimatedMinutes),'步骤合计与原任务时长不符')
  i.remainingMinutes=i.estimatedMinutes=n
  for(const v of steps)d.operations.push({op:'UPSERT_STEP',value:v,expectedRevision:null})
  d.dependencies=d.dependencies.concat(copy(result.dependencies))
  if(!d.dependencyReplaceItemIds.includes(i.id))d.dependencyReplaceItemIds.push(i.id)
  return steps.length
}

// Limit simultaneous provider requests. A failed suggestion cannot discard other
// tasks, mutate a manual graph, or make the offline planner unusable.
export async function autoSteps(s:Snapshot,d:Draft,split:Breakdown,now:number,ids?:string[]):Promise<number> {
  const candidates=draftItems(d).filter(i=>(!ids || ids.includes(i.id)) && canSplit(s,d,i,now))
  let count=0
  for(let k=0;k<candidates.length;k+=2) {
    const batch=candidates.slice(k,k+2)
    const results=await Promise.all(batch.map(async i=>{
      try{return await split(copy(i))}
      catch(_){return undefined}
    }))
    for(const [j,i] of batch.entries()) {
      const answer=results[j]
      try {
        requireRule(answer,'拆解服务未连接')
        count+=addBreakdown(s,d,i,answer,now)
      } catch(_) {
        d.notices=(d.notices ?? []).concat(['「'+i.title+'」暂未能自动拆解，已保留整项任务。'])
      }
    }
  }
  return count
}
