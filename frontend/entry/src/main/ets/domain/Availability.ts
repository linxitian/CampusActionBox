import type { Snapshot, Block, Item, Step, AvailabilityRule } from './Contracts'
import { calendar, dateKey, inDay, at, ms, weekday, MINUTE } from './Time'
import { requireRule } from './Rules'

export interface Span {
  start: number
  end: number
}
export interface DayWindows {
  date: string
  windows: Span[]
  budget: number
  preferred: AvailabilityRule[]
}

export function merge(raw:Span[]):Span[] {
  const out:Span[]=[]
  for (const r of raw.slice().sort((a,b)=>a.start-b.start || a.end-b.end)) {
    requireRule(r.start<r.end,'时间区间应为正')
    const prev=out[out.length-1]
    if (prev && r.start<=prev.end) prev.end=Math.max(prev.end,r.end)
    else out.push({start:r.start,end:r.end})
  }
  return out
}

export function subtract(raw:Span[],blocked:Span[]):Span[] {
  const result:Span[]=[]
  const busy=merge(blocked)
  let index=0
  for (const r of merge(raw)) {
    let start=r.start
    while (index<busy.length && busy[index].end<=start) index++
    while (index<busy.length && busy[index].start<r.end) {
      const b=busy[index]
      if (b.start>start) result.push({start,end:b.start})
      start=Math.max(start,b.end)
      if (start>=r.end) break
      index++
    }
    if (start<r.end) result.push({start,end:r.end})
  }
  return result
}

export function intersect(raw:Span[],other:Span[]):Span[] {
  const result:Span[]=[]
  const left=merge(raw),right=merge(other)
  let i=0,j=0
  while (i<left.length && j<right.length) {
    const start=Math.max(left[i].start,right[j].start)
    const end=Math.min(left[i].end,right[j].end)
    if (start<end) result.push({start,end})
    if (left[i].end<right[j].end) i++
    else j++
  }
  return result
}

export function minutes(spans:Span[]):number {
  return spans.reduce((n,span)=>n+Math.floor((span.end-span.start)/MINUTE),0)
}

export function span(block:Block):Span {
  return {start:ms(block.startAt),end:ms(block.endAt)}
}

export function padded(range:Span,minutes:number):Span {
  return {start:range.start-minutes*MINUTE,end:range.end+minutes*MINUTE}
}

export function freeDays(s:Snapshot,start:number,end:number,exclude:Set<string>=new Set()):DayWindows[] {
  const p=s.preferences
  const zone=p.timezone
  const pad=Math.max(p.bufferMinutes ?? 0,p.breakMinutes)*MINUTE
  const all=calendar(s,start-pad,end+pad).filter(b=>!exclude.has(b.id))
  const busy=all.map(b=>padded(span(b),b.mobility==='IMMUTABLE'?(p.bufferMinutes ?? 0):p.breakMinutes))
  const days:DayWindows[]=[]
  const last=dateKey(end-1,zone)
  let key=dateKey(start,zone)
  while (key<=last) {
    const rules=p.rules.filter(r=>r.weekday===weekday(key) || r.localDate===key)
    const ranges=(kind:string,dated:boolean):Span[]=>rules
      .filter(r=>r.kind===kind && (dated?r.localDate===key:r.localDate===null))
      .map(r=>({start:at(key,r.startMinute,zone),end:at(key,r.endMinute,zone)}))
    const base=subtract(ranges('AVAILABLE',false),ranges('PROTECTED',false))
    const open=subtract(merge(base.concat(ranges('AVAILABLE',true))),ranges('PROTECTED',true))
    const valid=intersect(open,[{start,end}])
    const windows=subtract(valid,busy)
    let used=s.dailyUsage?.find(x=>x.localDate===key)?.minutes ?? 0
    const a=Math.max(start,at(key,0,zone)),b=Math.min(end,at(key,1440,zone))
    for (const booked of all) {
      if (booked.mobility==='IMMUTABLE' || booked.status!=='ACTIVE') continue
      used+=Math.max(0,Math.ceil((Math.min(b,ms(booked.endAt))-Math.max(a,ms(booked.startAt)))/MINUTE))
    }
    days.push({date:key,windows,budget:Math.max(0,p.maxDailyTaskMinutes-used),preferred:rules.filter(r=>r.kind==='PREFERRED')})
    key=inDay(key,1)
  }
  return days
}

export function eligible(windows:Span[],item:Item,step?:Step):Span[] {
  let result=windows
  for (const w of step ? [item,step] : [item]) {
    if (w.executionWindows?.length) result=intersect(result,w.executionWindows.map(x=>({start:ms(x.startAt),end:ms(x.endAt)})))
    const start=w.earliestStartAt ? ms(w.earliestStartAt) : -8640000000000000
    const end=w.deadlineAt ? ms(w.deadlineAt) : 8640000000000000
    result=start<end ? intersect(result,[{start,end}]) : []
  }
  return result
}

export function remaining(i:Item | Step):number {
  return i.remainingMinutes ?? i.estimatedMinutes ?? 0
}

export function riskScore(i:Item,now:number,work:number,free:number,successors=0,habit=50):number {
  if (i.prioritySource==='USER') return i.priority
  const urgent=i.deadlineAt ? 100*Math.min(1,Math.max(0,1-(ms(i.deadlineAt)-now)/(168*60*MINUTE))) : 20
  const risk=100*Math.min(1,work/Math.max(free,1))
  return Math.round(0.35*urgent+0.25*(i.importance ?? i.priority)+0.2*risk+10*Math.min(1,successors/5)+0.1*habit)
}

export function availableMinutes(s:Snapshot,from:number,to:number):number {
  if (from>=to) return 0
  return freeDays(s,from,to).reduce((n,d)=>n+Math.min(d.budget,minutes(d.windows)),0)
}

export function executionMinutes(s:Snapshot,itemId:string,from:number,stepId?:string):number {
  // Planned coverage includes running sessions. Actual usage is recorded separately.
  return minutes(s.blocks.filter(b=>b.status==='ACTIVE' && ms(b.endAt)>from && b.itemId===itemId &&
    (!stepId || b.stepId===stepId)).map(span))
}
