import { pendingOnDay, timeHint } from './Pending'
import type { Block, Interval, Item, Snapshot, Step, Period } from './Contracts'
import type { State } from './State'
import { calendar, dateKey, weekNo, weekday, monday, ms, at, inDay, minuteOf, hm, MINUTE, live, occupied } from './Time'
import { availableMinutes, riskScore, remaining, executionMinutes, freeDays, minutes } from './Availability'

export const DAYS=['一','二','三','四','五','六','日']
export function md(day:string):string { return Number(day.slice(5,7))+'月'+Number(day.slice(8,10))+'日' }
export function dayTitle(day:string):string { return md(day)+' 星期'+DAYS[weekday(day)-1] }
export function dateTime(time:number,zone:string):string { return md(dateKey(time,zone))+' '+hm(minuteOf(time,zone)) }
export function localInput(time:number,zone:string):string { return dateKey(time,zone)+' '+hm(minuteOf(time,zone)) }
export function duration(n:number):string {
  const m=Math.max(0,Math.round(n))
  return (m>=60?Math.floor(m/60)+'小时':'')+(m%60 || !m?m%60+'分钟':'')
}
export function timeLabel(b:Block,zone:string):string {
  const first=dateKey(ms(b.startAt),zone),last=dateKey(ms(b.endAt),zone)
  return hm(minuteOf(ms(b.startAt),zone))+' – '+
    (first===last?'':inDay(first,1)===last?'次日 ':md(last)+' ')+hm(minuteOf(ms(b.endAt),zone))
}
export function windowLabel(w:Interval,zone:string):string {
  const a=ms(w.startAt),z=ms(w.endAt)
  const startDay=dateKey(a,zone),endDay=dateKey(z,zone)
  const startMin=minuteOf(a,zone),endMin=minuteOf(z,zone)
  const endOfDay=z===at(inDay(startDay,1),0,zone) || (startDay===endDay && endMin>=1439)
  if (startMin===0 && endOfDay) return '限 '+md(startDay)
  if (startMin>0 && endOfDay) return md(startDay)+' '+hm(startMin)+' 起'
  if (startDay===endDay) return md(startDay)+' '+hm(startMin)+'–'+hm(endMin)
  return dateTime(a,zone)+'–'+dateTime(z,zone)
}
export function parseTime(value:string,zone:string):number {
  const parts=value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2})[:：](\d{2})$/)
  if (!parts || Number(parts[3])>59 || Number(parts[2])>23) throw Error('请按 年-月-日 时:分 填写')
  return at(parts[1],Number(parts[2])*60+Number(parts[3]),zone)
}
export function parseHM(value:string):number {
  const parts=value.trim().match(/^(\d{1,2})[:：](\d{2})$/)
  if (!parts || Number(parts[1])>23 || Number(parts[2])>59) throw Error('请按 08:30 格式填写时间')
  return Number(parts[1])*60+Number(parts[2])
}
export function teachingWeek(s:Snapshot,day:string):string {
  for (const term of s.semesters) {
    const number=weekNo(term.week1Monday,day)
    if (number>=1 && number<=term.weekCount) return '第 '+number+' 周'
  }
  return ''
}
export function parts(s:Snapshot,id:string):Step[] {return s.steps.filter(v=>v.itemId===id && v.status!=='CANCELLED')}
export function progress(s:Snapshot,id:string):number {
  const steps=parts(s,id)
  return steps.length ? Math.round(100*steps.filter(v=>v.status==='COMPLETED').length/steps.length):0
}
export function title(s:Snapshot,b:Block):string {
  return (b.stepId?s.steps.find(x=>x.id===b.stepId)?.title:undefined) ?? s.items.find(i=>i.id===b.itemId)?.title ?? '内容已移除'
}
export function locationOf(s:Snapshot,b:Block):string {
  if (b.source==='COURSE') {
    const rule=s.courseRules.find(r=>b.id.startsWith(r.id+':'))
    const e=s.courseExceptions.find(x=>x.ruleId+':'+x.originalLocalDate===b.id)
    if (e?.location || rule?.location) return e?.location || rule?.location || ''
  }
  return s.items.find(i=>i.id===b.itemId)?.location ?? ''
}
export function nextSlot(s:Snapshot,id:string,now:number):Block|undefined {
  return s.blocks.filter(b=>b.itemId===id && occupied(b) && ms(b.endAt)>now)
    .sort((a,b)=>ms(a.startAt)-ms(b.startAt))[0]
}

export interface Totals {
  all:number
  today:number
  week:number
  month:number
  streak:number
  steps:number
  trend:number[]
  labels:string[]
}

export function totals(state:State,now:number,days=7):Totals {
  const zone=state.schedule.preferences.timezone
  const today=dateKey(now,zone),start=monday(today)
  const history=new Map<string,number>()
  const active=new Set<string>()
  const t:Totals={all:0,today:0,week:0,month:0,streak:0,steps:0,trend:[],labels:[]}
  for (const e of state.completions) {
    if (e.revokedAt!==null || e.completedAt>now) continue
    const day=dateKey(e.completedAt,zone)
    active.add(day)
    if (e.stepId) {t.steps++;continue}
    history.set(day,(history.get(day) ?? 0)+1)
    t.all++
    if (day===today) t.today++
    if (day>=start) t.week++
    if (day.slice(0,7)===today.slice(0,7)) t.month++
  }
  let last=active.has(today)?today:inDay(today,-1)
  while (active.has(last)) {t.streak++;last=inDay(last,-1)}
  for (let i=1-days;i<=0;i++) {
    const day=inDay(today,i)
    t.trend.push(history.get(day) ?? 0)
    t.labels.push(days===7?'周'+DAYS[weekday(day)-1]:String(Number(day.slice(-2))))
  }
  return t
}

export interface TaskRow {
  attention?:boolean
  item:Item
  subtitle:string
  risk:string
  urgent:boolean
  score:number
  bucket:number
  missing:number
  next?:Block
}

export function tasks(s:Snapshot,now:number,filter=0,q='',related=''):TaskRow[] {
  const zone=s.preferences.timezone,today=dateKey(now,zone)
  const output:TaskRow[]=[]
  const allDays=freeDays(s,now,now+7*86400000,new Set(s.blocks.filter(b=>b.mobility==='MOVABLE' && ms(b.startAt)>=now).map(b=>b.id)))
  const needle=q.trim().toLowerCase()
  for (const i of s.items) {
    if (i.kind==='COURSE' || (filter===2 ? !['COMPLETED','ARCHIVED'].includes(i.status) : filter===4?
      i.status!=='CANCELLED':!live(i.status))) continue
    const name=s.items.find(x=>x.id===i.relatedCourseId)?.title ?? ''
    if (related && i.relatedCourseId!==related) continue
    if (needle && ![i.title,i.description,i.location ?? '',name,...parts(s,i.id).map(x=>x.title)]
      .join(' ').toLowerCase().includes(needle)) continue
    const next=nextSlot(s,i.id,now)
    const current=!!next && ms(next.startAt)<=now
    const due=i.deadlineAt ? ms(i.deadlineAt) : Infinity
    const left=due-now,urgent=left<=2*86400000 && live(i.status)
    if (filter===1 && !urgent) continue
    const missing=i.kind==='FIXED'||i.pendingTime?0:Math.max(0,remaining(i)-executionMinutes(s,i.id,now))
    if (filter===3 && missing<=0 && !i.pendingTime) continue
    const risk=next?.status==='BLOCKED'?'需处理':urgent?left<0?'已逾期':dateKey(due,zone)===today?'今天截止':'即将截止':''
    const time=next ? (dateKey(ms(next.startAt),zone)===today?'今天':md(dateKey(ms(next.startAt),zone)))+' '+
      timeLabel(next,zone):i.pendingTime?timeHint(i.pendingTime):i.deadlineAt ? dateTime(due,zone)+' 截止':live(i.status)&&i.kind!=='FIXED'?'尚未安排':''
    const meta=[time,i.location || name].filter(Boolean).join('  ·  ')
    const free=allDays.reduce((sum,d)=>sum+Math.min(d.budget,minutes(d.windows.map(w=>(
      {start:w.start,end:Math.max(w.start,Math.min(w.end,due))})))),0)
    const score=riskScore(i,now,remaining(i),free)
    output.push({item:i,subtitle:meta,risk,urgent,score,missing,next,
      bucket:current?0:left<0?1:urgent?2:score>=75?3:next?4:5})
  }
  return output.sort((a,b)=>a.bucket-b.bucket||b.score-a.score||
    (a.next?ms(a.next.startAt):Infinity)-(b.next?ms(b.next.startAt):Infinity)||a.item.id.localeCompare(b.item.id))
}

// The list and its departure animation must use the very same filter and partition.
export function taskList(state:State,now:number,filter:number,search:string,course:string):TaskRow[] {
  const s=state.schedule
  const related=course && s.items.some(i=>i.id===course && i.kind==='COURSE' && live(i.status) && !state.deleted[i.id])?course:''
  const rows=tasks(s,now,filter,search,related).filter(r=>!state.deleted[r.item.id] ||
    (filter===2 && state.completions.some(e=>e.itemId===r.item.id && !e.revokedAt && !e.stepId)))
  if(filter!==0)return rows
  const attention:TaskRow[]=[],others:TaskRow[]=[]
  for(const r of rows) {
    r.attention=!!(r.urgent || r.risk || r.missing>0 || r.item.pendingTime || state.missed[r.item.id]>=2)
    if(r.attention)attention.push(r)
    else others.push(r)
  }
  return attention.concat(others)
}

export function taskSection(rows:TaskRow[],index:number):string {
  const r=rows[index]
  if(!r || r.attention===undefined || (index>0 && rows[index-1].attention===r.attention))return ''
  return r.attention?'需要关注':'其他事项'
}

export interface TimelineNote {
  slot:string
  text:string
  start:number|null
  end:number|null
}

export function timelineNotes(s:Snapshot,blocks:Block[],start:number,end:number):TimelineNote[] {
  if (!blocks.length) return []
  const result:TimelineNote[]=[]
  const day=start<end?freeDays(s,start,end)[0]:undefined
  let previous=0
  let available=day?.budget ?? 0
  for(let index=0;index<blocks.length;) {
    const first=blocks[index]
    const left=ms(first.startAt)
    let right=ms(first.endAt)
    let j=index+1
    while(j<blocks.length && ms(blocks[j].startAt)<right) {
      right=Math.max(right,ms(blocks[j].endAt))
      j++
    }
    if (index && day && available>=s.preferences.minSessionMinutes && previous<left) {
      const gap=day.windows.find(g=>g.start>=previous && g.end<=left &&
        (g.end-g.start)>=s.preferences.minSessionMinutes*MINUTE)
      if (gap) {
        const a=Math.ceil(gap.start/MINUTE)*MINUTE
        const length=Math.min(available,Math.floor((gap.end-a)/MINUTE))
        if(length>=s.preferences.minSessionMinutes) {
          result.push({slot:first.id,text:hm(minuteOf(a,s.preferences.timezone))+' 起可用 '+duration(length),
            start:a,end:a+Math.min(60,length)*MINUTE})
          available-=length
        }
      }
    }
    if (j>index+1)result.push({slot:first.id,text:'同一时段 · '+(j-index)+' 项',start:null,end:null})
    previous=right
    index=j
  }
  return result
}

export interface DayView {
  untimed:Item[]
  day:string
  heading:string
  blocks:Block[]
  upcoming?:Block
  countdown:string
  done:number
  pending:number
  available:number
  need:TaskRow[]
  notes:TimelineNote[]
}
export function dayView(state:State,now:number,selected:string):DayView {
  const s=state.schedule,zone=s.preferences.timezone,day=selected||dateKey(now,zone)
  const a=at(day,0,zone),z=at(day,1440,zone)
  const blocks=calendar(s,a,z,day<dateKey(now,zone))
  const upcoming=blocks.find(b=>ms(b.endAt)>now && b.status!=='BLOCKED')
  const due=upcoming ? Math.ceil((ms(upcoming.startAt)-now)/MINUTE) : 0
  const done=state.completions.filter(e=>!e.stepId && !e.revokedAt && e.completedAt>=a && e.completedAt<z).length
  const need=tasks(s,now).filter(r=>r.urgent||r.missing>0||r.risk==='需处理')
  const untimed=pendingOnDay(s,day)
  return {day,untimed,heading:[dayTitle(day),teachingWeek(s,day)].filter(Boolean).join('  ·  '),blocks,upcoming,
    countdown:upcoming?(due<=0?'进行中':duration(due)+'后开始'):'',done,
    pending:new Set(blocks.filter(b=>b.source!=='COURSE' && b.status!=='COMPLETED').map(b=>b.itemId)
      .concat(untimed.filter(i=>i.kind!=='COURSE').map(i=>i.id))).size,
    available:availableMinutes(s,Math.max(a,now),z),need:day===dateKey(now,zone)?need:[],
    notes:timelineNotes(s,blocks,Math.max(a,now),z)}
}

export interface Cell {
  id:string
  block:Block
  day:string
  dayNumber:number
  start:number
  end:number
  column:number
  width:number
  group:string[]
  color:number
  groupLocked:boolean
  groupBlocked:boolean
}

// Stable per item across insertions, completions and course weeks.
export function calendarColors(s:Snapshot):Map<string,number> {
  const result=new Map<string,number>()
  for(const i of s.items) {
    let hash=0
    for(const c of i.id)hash=(Math.imul(hash,31)+c.charCodeAt(0))>>>0
    result.set(i.id,hash%6)
  }
  return result
}

export interface AxisMark {id:string;label:string;top:number;height:number;period:boolean}
export function axisMarks(periods:Period[],cursor:number,scale:number):AxisMark[] {
  const rows:AxisMark[]=[]
  const bottom=1440*scale
  const nowTop=Math.max(0,Math.min(bottom-18,cursor*scale-9))
  function add(id:string,label:string,minute:number,period:boolean):void {
    const height=period?14:16
    const ideal=Math.max(0,Math.min(bottom-height,minute*scale-height/2))
    for(const offset of period?[0,-8,8,-17,17]:[0]) {
      const top=ideal+offset
      if(top<0 || top+height>bottom)continue
      if(cursor>=0 && top<nowTop+20 && top+height+2>nowTop)continue
      if(rows.some(r=>top<r.top+r.height+2 && top+height+2>r.top))continue
      rows.push({id,label,top,height,period})
      break
    }
  }
  for(const p of periods)add('p'+p.periodNo,'第'+p.periodNo+'节',(p.startMinute+p.endMinute)/2,true)
  for(let h=0;h<24;h++)add('h'+h,hm(h*60),h*60,false)
  return rows
}

export interface SlotTarget {
  id:string
  left:number
  top:number
  width:number
  height:number
}

// Expand a small card only into empty grid space. The native card that actually
// contains a touch must win even if several neighbouring 48-vp targets overlap.
export function nearestSlot(targets:SlotTarget[],x:number,y:number):string {
  let best=Infinity,chosen=''
  for(const t of targets) {
    const dx=Math.abs(x-t.left-t.width/2),dy=Math.abs(y-t.top-t.height/2)
    if(dx<=t.width/2 && dy<=t.height/2)return t.id
    if(dx>Math.max(24,t.width/2) || dy>Math.max(24,t.height/2))continue
    const cost=Math.max(0,dx-t.width/2)**2+Math.max(0,dy-t.height/2)**2
    if(cost<best) {best=cost;chosen=t.id}
  }
  return chosen
}

export function dragOffset(start:number,end:number,edge:number,dy:number,scale:number):number {
  const min=Math.min((end-start)*scale,19)
  const low=edge>0?min-(end-start)*scale:-start*scale
  const high=edge<0?(end-start)*scale-min:(1440-end)*scale
  return Math.min(high,Math.max(low,dy)) || 0
}

export function layout(s:Snapshot,day:string,index:number,history:boolean,colors:Map<string,number>=calendarColors(s)):Cell[] {
  const z=s.preferences.timezone,a=at(day,0,z),b=at(day,1440,z)
  const blocks=calendar(s,a,b,history)
  const cells:Cell[]=[]
  let active:Cell[]=[]
  let group:Cell[]=[]
  let columns=0
  const finish=():void=>{
    const ids=group.map(x=>x.block.id)
    const blocked=group.some(v=>v.block.status==='BLOCKED')
    const locked=group.some(v=>v.block.mobility==='LOCKED')
    for (const cell of group) {cell.width=columns;cell.group=ids;cell.groupBlocked=blocked;cell.groupLocked=locked}
    group=[]
    columns=0
  }
  for (const block of blocks) {
    const start=ms(block.startAt)<=a?0:minuteOf(ms(block.startAt),z)
    const end=ms(block.endAt)>=b?1440:Math.max(start+1,minuteOf(ms(block.endAt),z))
    active=active.filter(v=>v.end>start)
    if (!active.length) finish()
    let col=0
    while (active.some(v=>v.column===col)) col++
    const cell:Cell={id:ms(block.startAt)<a?block.id+'@'+day:block.id,block,day,dayNumber:index,start,end,column:col,width:1,group:[],groupLocked:false,groupBlocked:false,color:colors.get(block.itemId) ?? 0}
    group.push(cell)
    active.push(cell)
    cells.push(cell)
    columns=Math.max(columns,col+1)
  }
  finish()
  return cells
}

export function weekDates(day:string,weekStart:number,onlyDay=false):string[] {
  if (onlyDay) return [day]
  const start=inDay(day,-((weekday(day)-weekStart+7)%7))
  return Array.from({length:7},(_,j)=>inDay(start,j))
}

export function reasonText(code:string):string {
  const reason:Record<string,string>={NO_WINDOW:'没有合适的连续空档',DEADLINE_PASSED:'截止时间已过，请核对',
    DEPENDENCY:'前置步骤还无法完整安排',DAILY_LIMIT:'达到每日任务上限',LOCK_CONFLICT:'锁定时间需要手动处理',
    OUTSIDE_HORIZON:'当前规划期内时间不足',SOLVER_LIMIT:'暂未找到完整方案',MISSING_DATA:'需要补充估时',PAUSED:'请先核对错过的任务进度',PENDING:'等待可用的执行时段'}
  return reason[code] ?? '尚未安排'
}
