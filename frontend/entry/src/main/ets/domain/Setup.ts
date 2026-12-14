import type { State,DraftRecord } from './State'
import { copy } from './State'
import { applyPrefs } from './Settings'
import { requireRule } from './Rules'

export function shouldWelcome(state:State,drafts:DraftRecord[]):boolean {
  const s=state.schedule
  return !state.options.setupFinished && s.revision===0 && !s.items.length && !s.semesters.length &&
    !state.sources.length && !drafts.length && !state.completions.length
}

export function setupLimits(state:State,daily:number,length:number,rest:number):void {
  const p=copy(state.schedule.preferences)
  requireRule(daily>=1 && daily<=1440 && length>=1 && length<=1440 && rest>=0 && rest<=1440,
    '请核对单次分钟、每日上限和休息间隔')
  p.maxDailyTaskMinutes=daily
  p.minSessionMinutes=Math.min(length,p.minSessionMinutes)
  p.preferredSessionMinutes=length
  p.maxSessionMinutes=Math.max(length,p.maxSessionMinutes ?? 120)
  p.breakMinutes=rest
  applyPrefs(state,p)
  state.options.setupFinished=true
}
