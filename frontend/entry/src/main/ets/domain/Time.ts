import type { Block, CourseRule, Semester, Snapshot } from './Contracts'

export const MINUTE = 60000
export const DAY = MINUTE * 1440
export const ms = (value: string): number => Date.parse(value)
export const iso = (value: number): string => new Date(value).toISOString()
export const pad = (value: number): string => String(value).padStart(2, '0')
export const overlaps = (a: number, b: number, c: number, d: number): boolean => a < d && c < b
export const live = (status: string): boolean => status === 'PENDING' || status === 'IN_PROGRESS'
export const occupied = (b: Block): boolean => b.status === 'ACTIVE' || b.status === 'BLOCKED'
export const inDay = (day: string, amount: number): string => iso(ms(day + 'T00:00:00Z') + amount * DAY).slice(0, 10)
export const weekday = (day: string): number => new Date(day + 'T00:00:00Z').getUTCDay() || 7
export const monday = (day: string): string => inDay(day, 1 - weekday(day))
export const weekNo = (start: string, day: string): number => Math.floor((ms(day) - ms(start)) / (7 * DAY)) + 1

let platformZone = ''
export function configureZone(name: string): void {
  if (name && (name.includes('/') || name === 'UTC')) platformZone = name
}

export function deviceZone(): string {
  if (platformZone) return platformZone
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch (_) {
    return 'Asia/Shanghai'
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()

function wall(time: number, zone: string): number {
  if (!Number.isFinite(time)) throw Error('日期时间无效')
  if ((zone === 'Asia/Shanghai' || zone === 'Asia/Taipei') && time > 694224000000) return time + 480 * MINUTE
  if (zone === 'UTC') return time
  let fmt = formats.get(zone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    formats.set(zone, fmt)
  }
  const parts = fmt.formatToParts(time)
  const value = (key: string): number => Number(parts.find(p => p.type === key)?.value)
  return Date.UTC(value('year'), value('month') - 1, value('day'), value('hour') % 24, value('minute'))
}

export function dateKey(time: number, zone: string): string {
  return iso(wall(time, zone)).slice(0, 10)
}

/** Follow midnight and timezone changes only when the page already followed today. */
export function followToday(selected:string,previous:string,today:string):string {
  return selected===previous?today:selected
}

export function minuteOf(time: number, zone: string): number {
  const t = new Date(wall(time, zone))
  return t.getUTCHours() * 60 + t.getUTCMinutes()
}

export function hm(m: number): string {
  return pad(Math.floor(m / 60)) + ':' + pad(m % 60)
}

export function at(day: string, minute: number, zone: string): number {
  const base = ms(day + 'T00:00:00Z')
  if (!Number.isFinite(base) || iso(base).slice(0, 10) !== day || !Number.isInteger(minute) || minute < 0 || minute > 1440) {
    throw Error('请核对日期和时间')
  }
  const target = base + minute * MINUTE
  if ((zone === 'Asia/Shanghai' || zone === 'Asia/Taipei') && base > 694224000000) return target - 480 * MINUTE
  const candidates = new Set<number>()
  for (const probe of [target - DAY, target, target + DAY]) {
    const guess = target - (wall(probe, zone) - probe)
    if (wall(guess, zone) === target) candidates.add(guess)
  }
  if (candidates.size !== 1) throw Error('此时间处于时区转换中，请改选明确时间')
  return Array.from(candidates)[0]
}

export interface Occurrence extends Block {
  ruleId: string
  originalDay: string
  place: string | null
  periodText: string
}

export function periodLabel(first:number,last:number):string {
  return first===last ? String(first) : first+'–'+last
}

export function teachingWeeks(weeks:number[]):string {
  const values=Array.from(new Set(weeks)).sort((a,b)=>a-b)
  if (!values.length) return '待补充周次'
  const first=values[0], last=values[values.length-1]
  if (values.length>=3 && values.every((v,k)=>v===first+2*k)) {
    return '第 '+first+'–'+last+' 周（'+(first%2?'单周':'双周')+'）'
  }
  const parts:string[]=[]
  for (let i=0;i<values.length;i++) {
    let j=i
    while (j+1<values.length && values[j+1]===values[j]+1) j++
    parts.push(periodLabel(values[i],values[j]))
    i=j
  }
  return '第 '+parts.join('、')+' 周'
}

export function courseDay(rule: CourseRule, semester: Semester, week: number): string {
  return inDay(semester.week1Monday, (week - 1) * 7 + rule.weekday - 1)
}

export function courses(s: Snapshot, from: number, to: number): Occurrence[] {
  const result: Occurrence[] = []
  const active = new Set(s.items.filter(i => i.kind === 'COURSE' && live(i.status)).map(i => i.id))
  const exceptions = new Map(s.courseExceptions.map(e => [e.ruleId + ':' + e.originalLocalDate, e]))
  for (const rule of s.courseRules) {
    if (!active.has(rule.itemId)) continue
    const term = s.semesters.find(t => t.id === rule.semesterId)
    const first = term?.periods.find(p => p.periodNo === rule.startPeriod)
    const last = term?.periods.find(p => p.periodNo === rule.endPeriod)
    if (!term || !first || !last) throw Error('请补充学期和课程节次')
    for (const week of rule.weeks) {
      const day = courseDay(rule, term, week)
      const id = rule.id + ':' + day
      const exception = exceptions.get(id)
      if (exception?.action === 'CANCEL') continue
      const a = exception?.startAt ? ms(exception.startAt) : at(day, first.startMinute, term.timezone)
      const z = exception?.endAt ? ms(exception.endAt) : at(day, last.endMinute, term.timezone)
      if (!overlaps(a, z, from, to)) continue
      result.push({ id, itemId: rule.itemId, stepId: null, startAt: iso(a), endAt: iso(z),
        mobility: 'IMMUTABLE', source: 'COURSE', status: 'ACTIVE', revision: exception?.revision ?? rule.revision,
        ruleId: rule.id, originalDay: day, place: exception?.location ?? rule.location,
        periodText: exception ? '已调课' : periodLabel(rule.startPeriod,rule.endPeriod) + ' 节' })
    }
  }
  return result
}

export function calendar(s: Snapshot, from: number, to: number, history = false): Block[] {
  const active = new Set(s.items.filter(i => live(i.status) || (history && i.status === 'COMPLETED')).map(i => i.id))
  return s.blocks.filter(b => b.source !== 'COURSE' && active.has(b.itemId) &&
    (occupied(b) || (history && b.status === 'COMPLETED')) && overlaps(ms(b.startAt), ms(b.endAt), from, to))
    .concat(courses(s, from, to)).sort((a, b) => ms(a.startAt) - ms(b.startAt) || ms(a.endAt) - ms(b.endAt)
      || a.id.localeCompare(b.id))
}
