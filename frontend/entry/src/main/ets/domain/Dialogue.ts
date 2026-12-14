import type { ChatTurn, Draft, Item, Preferences, UpsertItem, PlanResult } from './Contracts'
import type { State } from './State'
import { copy } from './State'
import { live } from './Time'
import { activatePending, partialDraft } from './Pending'

export function threadKey(d:Draft):string {
  if (d.planItemId)return 'item:'+d.planItemId
  if (d.wholePlan) return 'plan'
  const items=d.operations.filter(o=>o.op==='UPSERT_ITEM').map(o=>(o as UpsertItem).value.id)
  // A joint conversation is private to this draft, never exposed to a single unrelated item.
  return items.length===1?'item:'+items[0]:''
}
export function recall(state:State,key:string):ChatTurn[] {
  return copy(state.threads?.find(t=>t.key===key)?.turns ?? [])
}
export function remember(state:State,key:string,turns:ChatTurn[]):void {
  if (!key)return
  const threads=(state.threads ?? []).filter(t=>t.key!==key)
  if (turns.length)threads.unshift({key,turns:copy(turns.slice(-12))})
  let total=0
  state.threads=threads.slice(0,24).filter(t=>{
    total+=JSON.stringify(t).length
    return total<160000
  })
}
export function planSummary(plan?:PlanResult|null):string {
  if (!plan) return '还没有可用的规划，日程仍可保存。'
  const made=plan.operations.filter(o=>o.op==='CREATE_BLOCK').length
  const moved=plan.operations.filter(o=>o.op==='MOVE_BLOCK').length
  const removed=plan.operations.length-made-moved
  const missing=plan.unscheduled.reduce((n,r)=>n+r.remainingMinutes,0)
  const parts:string[]=[]
  if(made)parts.push('新增 '+made+' 个时段')
  if(moved)parts.push('移动 '+moved+' 个时段')
  if(removed)parts.push('移除 '+removed+' 个时段')
  if(missing)parts.push(missing+' 分钟还未安排')
  return parts.length?parts.join('，')+'。':'原有安排可以保留。'
}
export function workItems(state:State):Item[] {
  return state.schedule.items.filter(i=>live(i.status) && (i.kind==='FLEXIBLE'||i.kind==='PROJECT') && !state.deleted[i.id])
}
export function participate(i:Item,p:Preferences,now?:number):void {
  activatePending(i,p.timezone,now)
  if (!i.estimatedMinutes)i.estimatedMinutes=i.remainingMinutes=Math.min(30,p.preferredSessionMinutes)
}
export function workingDraft(state:State,items:Item[],id:string,whole=false,include:string[]=[],focus='',now?:number):Draft {
  const d=partialDraft(state,items,id)
  d.wholePlan=whole
  if(focus)d.planItemId=focus
  d.conversation=recall(state,threadKey(d))
  for(const o of d.operations)if(o.op==='UPSERT_ITEM') {
    const item=(o as UpsertItem).value
    if (item.pendingTime && ['FLEXIBLE','PROJECT'].includes(item.kind) && include.includes(item.id))
      activatePending(item,state.schedule.preferences.timezone,now)
  }
  if (whole) d.summary=focus?'任务规划预览':'整体规划预览'
  return d
}
