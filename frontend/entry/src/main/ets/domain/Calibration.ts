import type { Draft, Item } from './Contracts'
import type { State } from './State'
import { draftItems, draftSteps } from './Draft'
import { splitMinutes } from './Editor'

// Use a deliberately conservative signature for repeat work. Names and individual
// completion times stay local. Insufficient evidence leaves the original PERT intact.
function family(i:Item):string {
  const text=i.title.toLowerCase().replace(/[\s·、，。_#()（）【】［］-]/g,'')
    .replace(/第?[0-9一二三四五六七八九十]+[章节次篇周份]?/g,'')
  return text.length>=2?i.kind+'|'+(i.relatedCourseId ?? '')+'|'+text:''
}

export function historyRatios(state:State,item:Item):number[] {
  const match=family(item)
  if (!match) return []
  const similar=new Map(state.schedule.items.filter(i=>family(i)===match && i.estimatedMinutes &&
    (i.status==='COMPLETED' || i.status==='ARCHIVED')).map(i=>[i.id,i.estimatedMinutes!]))
  const measured=new Map<string,number>()
  for (const e of state.completions) if(e.stepId && !e.revokedAt && e.actualMinutes) measured.set(e.stepId,e.actualMinutes)
  const ratios:number[]=[]
  const finished=state.completions.filter(e=>!e.stepId && e.revokedAt===null && similar.has(e.itemId))
    .sort((a,b)=>a.completedAt-b.completedAt || a.id.localeCompare(b.id))
  for (const e of finished) {
    let duration=e.actualMinutes
    if (!duration) {
      const steps=state.schedule.steps.filter(x=>x.itemId===e.itemId && x.status!=='CANCELLED')
      if (steps.length && steps.every(x=>x.status==='COMPLETED' && measured.has(x.id))) {
        duration=steps.reduce((sum,x)=>sum+measured.get(x.id)!,0)
      }
    }
    if (duration) ratios.push(duration/similar.get(e.itemId)!)
  }
  return ratios.slice(-500)
}

export function calibrate(state:State,draft:Draft):boolean {
  const allowed=new Set(draft.autoEstimateItemIds ?? [])
  // Consume the server marker once. Subsequent edits always take precedence.
  draft.autoEstimateItemIds=[]
  let changed=false
  for (const item of draftItems(draft)) {
    if (!allowed.has(item.id) || !item.estimatedMinutes || !['PROJECT','FLEXIBLE'].includes(item.kind) ||
      state.schedule.items.some(v=>v.id===item.id)) continue
    const ratios=historyRatios(state,item)
    if (ratios.length<5)continue
    const multiplier=ratios.reduce((acc,value)=>0.8*acc+0.2*value,1)
    const parts=draftSteps(draft,item.id)
    const calibrated=Math.max(parts.length,Math.min(525600,Math.ceil(item.estimatedMinutes*Math.min(2,Math.max(0.5,multiplier)))))
    if (item.estimatedMinutes===calibrated)continue
    const before=item.estimatedMinutes
    splitMinutes(parts,calibrated)
    item.estimatedMinutes=item.remainingMinutes=calibrated
    if (!draft.notices)draft.notices=[]
    draft.notices.push('根据本机 '+ratios.length+' 次同类记录，「'+item.title+'」从 '+before+' 分钟调整为 '+calibrated+' 分钟。')
    changed=true
  }
  if(changed) draft.plan=null
  return changed
}
