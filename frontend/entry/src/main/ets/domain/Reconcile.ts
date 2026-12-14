import type { Reminder } from './State'

export interface Scheduled {
  handle:number
  tag:number
}

export interface ReminderPort {
  enabled():Promise<boolean>
  active():Promise<Scheduled[]>
  add(r:Reminder,tag:number):Promise<number>
  remove(handle:number):Promise<void>
}

// Replacement of all user data is allowed only after every system reminder owned by
// this application has been retired. A failed cancellation leaves the SQL rows intact.
export async function retire(port:ReminderPort):Promise<void> {
  const present=await port.active()
  for (const item of present) await port.remove(item.handle)
  if ((await port.active()).length) throw Error('系统提醒仍在生效，请稍后重试')
}

export function notificationId(key:string,revision:number):number {
  let value=2166136261
  for (const c of key+':'+revision) value=Math.imul(value ^ c.charCodeAt(0),16777619)
  return (value>>>1) || 1
}

export interface FinalState {
  id:string
  revision:number
  actual:string
  handle:number|null
}

// Reconcile system IDs by a stable logical key and revision. Recovered handles also cover
// termination between a successful system publish and the database acknowledgement.
const SYSTEM_WINDOW=30
interface ServiceFailure {code?:number}
export async function synchronize(rows:Reminder[],port:ReminderPort,now:number):Promise<FinalState[]> {
  const enabled=await port.enabled()
  const wanted=rows.filter(r=>enabled && r.desired==='SCHEDULED' && r.at>now)
    .sort((a,b)=>a.at-b.at || a.key.localeCompare(b.key)).slice(0,SYSTEM_WINDOW)
  const selected=new Set(wanted.map(r=>r.id))
  const tags=new Map(wanted.map(r=>[notificationId(r.key,r.revision),r]))
  const retained=new Map<number,number>()
  const changes:FinalState[]=[]
  const existing=await port.active()
  // The adapter only enumerates notifications owned by this application.
  const errors=new Set<number>()
  for(const live of existing) {
    if(tags.has(live.tag) && !retained.has(live.tag)) retained.set(live.tag,live.handle)
    else {
      try {await port.remove(live.handle)}
      catch (_) {errors.add(live.handle)}
    }
  }
  for (const r of rows) {
    if(errors.has(r.systemId ?? -1)) {
      changes.push({id:r.id,revision:r.revision,actual:'FAILED',handle:r.systemId})
    } else if (r.desired==='CANCELLED' || r.at<=now || !selected.has(r.id)) {
      changes.push({id:r.id,revision:r.revision,actual:r.desired==='CANCELLED'?'CANCELLED':
        (r.at<=now && r.actual==='SCHEDULED') || r.actual==='FIRED'?'FIRED':'PENDING',handle:null})
    }
  }
  // A device can grant fewer slots than the app limit. Evict the farthest
  // retained reminder on quota errors, never suppress a later urgent request.
  let full=false
  for (const [index,r] of wanted.entries()) {
    if (errors.has(r.systemId ?? -1)) continue
    const tag=notificationId(r.key,r.revision)
    let handle=retained.get(tag)
    let failed=false
    while(handle===undefined && !full && !errors.size) {
      try {handle=await port.add(r,tag)}
      catch (err) {
        if((err as ServiceFailure).code!==1700002) {
          failed=true
          break
        }
        const later=wanted.slice(index+1).reverse().find(x=>retained.has(notificationId(x.key,x.revision)))
        if(!later) {full=true;break}
        const lastTag=notificationId(later.key,later.revision)
        const lastHandle=retained.get(lastTag)!
        try {await port.remove(lastHandle);retained.delete(lastTag)}
        catch(_){errors.add(lastHandle);failed=true;break}
      }
    }
    changes.push({id:r.id,revision:r.revision,actual:handle!==undefined?'SCHEDULED':
      failed || errors.size?'FAILED':'PENDING',handle:handle ?? null})
  }
  return changes
}

export function applyAcknowledgements(rows:Reminder[],changes:FinalState[]):void {
  const byId=new Map(changes.map(item=>[item.id,item]))
  for (const r of rows) {
    const applied=byId.get(r.id)
    if (!applied || r.revision!==applied.revision)continue
    r.actual=applied.actual
    r.systemId=applied.handle
  }
}
