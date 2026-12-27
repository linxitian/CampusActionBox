import type { Draft, Item } from './Contracts'
import type { DraftRecord,State,RetainedStep } from './State'
import {copy} from './State'
import {draftItems,draftSteps,draftBlocks,previewRows,onlyUntimed} from './Draft'
import type {DiffRow} from './Draft'
import {equal} from './Changes'
import {dateTime} from './Views'
import {ms,live} from './Time'
import {isTimePoint, needsInfo, pendingItems, timeHint} from './Pending'

export function nonempty(d:DraftRecord):boolean {
  return !!(d.draft || d.text.trim() || d.images.length)
}

export function inputMatches(d:DraftRecord):boolean {
  const raw=d.lastInput
  return !!raw && raw.text===d.text && equal(raw.images,d.images) && raw.referenceAt===d.referenceAt
}

// Older app versions could write a new source and an earlier preview in one row.
// The source wins, and the prior preview remains available as a separate action.
export function readRecord(json:string):DraftRecord {
  const record=JSON.parse(json) as DraftRecord
  if(record.status==='READY' && record.lastInput && !inputMatches(record))record.status='PENDING'
  return record
}

export function savedRows(state:State,record:DraftRecord):DiffRow[] {
  if(!record.draft || record.status!=='READY')return []
  return record.previewRows ?? previewRows(state,record.draft)
}

export function titleFor(d:DraftRecord):string {
  if(d.manualPlan && d.status==='READY') {
    if(d.draft?.planItemId) {
      const id=d.draft.planItemId
      const i=draftItems(d.draft).find(v=>v.id===id)
      return i?'规划 · '+i.title:'单项时间规划'
    }
    return '整体时间规划'
  }
  if (d.status==='READY' && d.draft) {
    const items=draftItems(d.draft)
    const titles=items.map(i=>i.title).filter(Boolean)
    if (titles.length) return (d.supplement?'调整 · ':'')+titles.slice(0,2).join('、')+
      (items.length>2?' 等 '+items.length+' 项':'')
  }
  return d.text.trim().replace(/\s+/g,' ').slice(0,60) || (d.images.length?'图片日程 · '+d.images.length+' 张':
    d.draft?.summary || '日程预览')
}

// A draft is a snapshot. Never substitute a later plan or include a removed block.
export function capturePreview(state:State,d:DraftRecord,now:number):void {
  if(!d.draft)return
  d.previewRows=previewRows(state,d.draft)
  const changed=new Set(d.previewRows.map(b=>b.id))
  const steps=new Set(draftItems(d.draft).flatMap(i=>draftSteps(d.draft!,i.id)).filter(x=>live(x.status)).map(x=>x.id))
  d.retainedSteps=state.schedule.blocks.filter(b=>b.stepId && steps.has(b.stepId) && b.status==='ACTIVE' &&
    ms(b.endAt)>now && !changed.has(b.id)).map(b=>({stepId:b.stepId!,startAt:b.startAt}))
}

export function needsReviewFor(d:DraftRecord):boolean {
  return !!(d.draft?.operations.length || d.draft?.plan?.operations.length)
}

// Only show times present in this preview. Committed sessions can change behind a draft.
export function stepTimes(rows:DiffRow[],zone:string,retained:RetainedStep[]=[]):Map<string,string> {
  const starts=new Map<string,number>()
  const counts=new Map<string,number>()
  for(const row of rows) {
    if(!row.stepId || !row.startAt)continue
    starts.set(row.stepId,Math.min(starts.get(row.stepId) ?? Infinity,ms(row.startAt)))
    counts.set(row.stepId,(counts.get(row.stepId) ?? 0)+1)
  }
  const changed=new Set(starts.keys())
  for(const r of retained) {
    starts.set(r.stepId,Math.min(starts.get(r.stepId) ?? Infinity,ms(r.startAt)))
    counts.set(r.stepId,(counts.get(r.stepId) ?? 0)+1)
  }
  const labels=new Map<string,string>()
  for(const [key,start] of starts) {
    const n=counts.get(key) ?? 0
    labels.set(key,(changed.has(key)?'建议 ':'保留 ')+dateTime(start,zone)+(n>1?' 起，共 '+n+' 段':''))
  }
  return labels
}

export function captionFor(d:DraftRecord,zone:string):string {
  if(d.status!=='READY' || !d.draft)return ''
  const i=draftItems(d.draft)[0]
  if(!i)return ''
  const block=draftBlocks(d.draft,i.id)[0]
  const when=block?dateTime(ms(block.startAt),zone):i.deadlineAt?dateTime(ms(i.deadlineAt),zone)+' 截止':
    i.pendingTime?.localDate?timeHint(i.pendingTime):''
  return [when,i.location].filter(Boolean).join(' · ')
}

export function detailFor(d:DraftRecord):string {
  const info=[d.status==='FAILED'?'识别未完成':d.status==='READY'?'可继续预览':'编辑中']
  if(d.images.length)info.push(d.images.length+' 张图片')
  if(d.draft && d.status==='READY') {
    const steps=draftItems(d.draft).reduce((n,i)=>n+draftSteps(d.draft!,i.id).length,0)
    if(steps)info.push(steps+' 个步骤')
    if(d.draft.conversation?.length)info.push(d.draft.conversation.length+' 轮对话')
  } else if (d.draft)info.push('另有上次预览')
  if(d.pendingInstruction?.trim())info.push('有未发送内容')
  return info.join(' · ')
}

// A new input can never inherit an older AI result, undo stack or conversation.
// An edited preview source forks only once, leaving the original preview recoverable.
export function revisedInput(current:DraftRecord,blank:DraftRecord,text:string,images:string[],ref:number|null):DraftRecord {
  const fresh=current.status==='READY' && !!current.draft
  const next=copy(fresh?blank:current)
  next.text=text
  next.images=images.slice()
  next.referenceAt=ref
  next.manualPlan=false
  next.supplement=false
  next.keepSourceImage=false
  next.repeatedSource=false
  next.status='PENDING'
  next.hash=''
  if(current.referenceAt!==ref || fresh)delete next.referenceText
  if(!next.draft) {
    delete next.pendingInstruction
    delete next.previewRows
    delete next.retainedSteps
  }
  return next
}

export function fingerprint(d:DraftRecord):string {
  // The version and timestamp describe a write, not the content being written.
  return JSON.stringify({...d,version:0,updatedAt:0})
}

export function priorPreview(record:DraftRecord,blank:DraftRecord):DraftRecord {
  const old=copy(record)
  if(record.status!=='READY' && record.lastInput && !inputMatches(record)) {
    old.id=blank.id
    old.createdAt=blank.createdAt
    old.version=0
    delete old.referenceText
  }
  if(old.lastInput) {
    old.text=old.lastInput.text
    old.images=old.lastInput.images.slice()
    old.referenceAt=old.lastInput.referenceAt
    old.hash=old.lastInput.hash
  }
  old.status='READY'
  return old
}

export function canResumeWithoutPrompt(record:DraftRecord):boolean {
  return !!record.draft && record.status==='READY'
}

export function unusedImages(state:State,records:DraftRecord[],removed:DraftRecord):string[] {
  const reserved=new Set(state.sources.flatMap(s=>s.images))
  for(const record of records) {
    for(const path of [...record.images,...(record.lastInput?.images ?? [])])reserved.add(path)
  }
  return Array.from(new Set([...removed.images,...(removed.lastInput?.images ?? [])])).filter(p=>!reserved.has(p))
}


export function supplementItems(state: State, target: string | string[]): Item[] {
  if (target === '') return pendingItems(state.schedule, state.options.hiddenPending)
  const selected = new Set(Array.isArray(target) ? target : [target])
  return state.schedule.items.filter(item => selected.has(item.id) && live(item.status) && !state.deleted[item.id])
}

export function acceptedPreview(state: State, record: DraftRecord, draft: Draft, now: number,
                                remember: boolean, sentInstruction: boolean): DraftRecord {
  const next = copy(record)
  next.previous = remember ? next.draft : null
  next.draft = draft
  capturePreview(state, next, now)
  if (sentInstruction) next.pendingInstruction = ''
  next.lastInput = {text:next.text, images:next.images, referenceAt:next.referenceAt, hash:next.hash}
  next.status = 'READY'
  return next
}

export interface ConfirmationSummary {
  description: string
  message: string
  route: string
}

export function confirmationSummary(state: State, record: DraftRecord, draft: Draft): ConfirmationSummary {
  const items = draftItems(draft)
  const count = items.length
  const pending = items.filter(item => needsInfo(item) && !state.options.hiddenPending?.includes(item.id)).length
  const pointsOnly = count > 0 && items.every(isTimePoint) && onlyUntimed(draft)
  let description = '已更新日程'
  if (pointsOnly && !record.supplement) description = '已将 ' + count + ' 项加入课表'
  else if (count) {
    description = (record.supplement ? '已更新 ' : '已保存 ') + count + ' 项'
    if (pending) description += '，其中 ' + pending + ' 项信息待定'
  }
  const changes = savedRows(state, record).length
  if (record.manualPlan) description = '已应用新的规划'
  else if (changes) description += '，调整 ' + changes + ' 个时段'
  const message = pending ? '已保存，' + pending + ' 项信息待定，补全后可完整生效。' : description
  let route = ''
  if (pending) route = 'untimed'
  else if (pointsOnly && count === 1) route = 'point:' + items[0].id
  return {description, message, route}
}
