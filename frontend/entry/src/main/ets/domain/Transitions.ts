import type { TaskRow } from './Views'
import type { Block } from './Contracts'
import type { State } from './State'
import { live } from './Time'

// Outgoing cards may be presented for a few frames. The repository and all totals
// already reflect the commit. These transient rows cannot be edited or persisted.
export interface Leaving {
  id:string
  itemId:string
  stepId:string
  date:string
  blocks:{position:number;value:Block}[]
  tasks:{position:number;value:TaskRow}[]
}

export function departures(previous:State,updated:State,keys:Set<string>,date:string,blocks:Block[],rows:TaskRow[]):Leaving[] {
  const existing=new Set(previous.completions.map(e=>e.id))
  const result:Leaving[]=[]
  for(const e of updated.completions) {
    const key=e.stepId ?? e.itemId
    if (e.revokedAt || existing.has(e.id) || !keys.has(key))continue
    const parent=updated.schedule.items.find(i=>i.id===e.itemId)
    if (!parent)continue
    const complete=!live(parent.status)
    const out:Leaving={id:e.id,itemId:e.itemId,stepId:e.stepId ?? '',date,blocks:[],tasks:[]}
    blocks.forEach((b,index)=>{
      if (e.itemId===b.itemId && (complete||e.stepId===b.stepId))out.blocks.push({position:index,value:b})
    })
    const position=rows.findIndex(r=>r.item.id===e.itemId)
    if (complete && position>=0)out.tasks.push({position,value:rows[position]})
    result.push(out)
  }
  return result
}

export function includeDeparting<T>(liveRows:T[],pending:{position:number;value:T}[],id:(v:T)=>string):T[] {
  if (!pending.length) return liveRows
  const rows=liveRows.slice()
  for (const p of pending.slice().sort((a,b)=>a.position-b.position)) {
    if(!rows.some(r=>id(r)===id(p.value))) rows.splice(p.position,0,p.value)
  }
  return rows
}
