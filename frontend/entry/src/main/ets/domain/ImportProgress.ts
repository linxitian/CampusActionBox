import type { Draft, Error as WireError } from './Contracts'
import { matches } from './Shapes'

export type ImportStageId = 'SAVING' | 'RECOGNIZING' | 'UNDERSTANDING' | 'ORGANIZING' | 'PLANNING' | 'DONE'

export interface ImportStage {
  id: ImportStageId
  label: string
}

const STAGE_MAP: Record<string, string> = {
  SAVING: '保存输入',
  RECOGNIZING: '正在识别',
  UNDERSTANDING: '正在理解',
  ORGANIZING: '正在整理',
  PLANNING: '正在结合已有日程规划',
  DONE: '预览生成完成'
}

export function stageLabel(id: ImportStageId): string {
  return STAGE_MAP[id] ?? '处理中'
}

export function visibleImportStage(stage: ImportStage): ImportStage | null {
  if (stage.id === 'ORGANIZING' || stage.id === 'DONE') return null
  return stage
}

export function formatBusyLabel(label: string, elapsedSeconds: number): string {
  if (!label) return ''
  const secs = Math.floor(elapsedSeconds)
  return secs >= 1 ? label + ' · ' + secs + 's' : label
}

export class CancelHandle {
  private aborted: boolean = false
  private listeners: Array<() => void> = []

  get cancelled(): boolean {
    return this.aborted
  }

  onCancel(fn: () => void): () => void {
    if (this.aborted) {
      try {
        fn()
      } catch (_) {}
      return () => {}
    }
    this.listeners.push(fn)
    return () => {
      const i = this.listeners.indexOf(fn)
      if (i >= 0) this.listeners.splice(i, 1)
    }
  }

  cancel(): void {
    if (this.aborted) return
    this.aborted = true
    const pending = this.listeners.splice(0, this.listeners.length)
    for (const fn of pending) {
      try {
        fn()
      } catch (_) {}
    }
  }
}

export function isImportStageId(value: string): boolean {
  return (
    value === 'RECOGNIZING' ||
    value === 'UNDERSTANDING' ||
    value === 'ORGANIZING' ||
    value === 'PLANNING' ||
    value === 'DONE'
  )
}

interface StreamFrame {
  type?: string
  stage?: string
  message?: string
  draft?: Draft
  error?: WireError
}

export class ImportStreamParser {
  private buffer: string = ''
  private totalChars: number = 0
  private maxChars: number
  private onStage?: (stage: ImportStage) => void
  private draft: Draft | null = null
  private errorMessage: string = ''
  private sawEnvelope: boolean = false

  constructor(onStage?: (stage: ImportStage) => void, maxChars: number = 4 * 1024 * 1024) {
    this.onStage = onStage
    this.maxChars = maxChars
  }

  push(chunk: string): void {
    if (!chunk) return
    this.totalChars += chunk.length
    if (this.totalChars > this.maxChars) throw Error('服务返回的数据过大，请分批导入')
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) this.consume(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private consume(line: string): void {
    let parsed: StreamFrame
    try {
      parsed = JSON.parse(line) as StreamFrame
    } catch (_) {
      throw Error('服务返回的数据格式有误，原内容已保留')
    }
    if (!parsed || typeof parsed !== 'object') {
      throw Error('服务返回的数据格式有误，原内容已保留')
    }
    if (parsed.type === 'stage') {
      this.sawEnvelope = true
      if (typeof parsed.stage === 'string' && isImportStageId(parsed.stage)) {
        const id = parsed.stage as ImportStageId
        const custom = typeof parsed.message === 'string' ? parsed.message.trim().slice(0, 40) : ''
        this.onStage?.({ id, label: custom || stageLabel(id) })
      }
      return
    }
    if (parsed.type === 'result') {
      this.sawEnvelope = true
      if (!matches(parsed.draft, 'Draft')) {
        throw Error('服务返回的数据格式有误，原内容已保留')
      }
      this.draft = parsed.draft as Draft
      return
    }
    if (parsed.type === 'error') {
      this.sawEnvelope = true
      const msg = typeof parsed.error?.message === 'string' ? parsed.error.message.trim().slice(0, 180) : ''
      this.errorMessage = msg || '识别未完成，请重试'
      return
    }
    // Backward compatibility: accept a direct Draft JSON body when talking to a non-streaming server.
    if (!this.sawEnvelope && matches(parsed, 'Draft')) {
      this.draft = JSON.parse(line) as Draft
      return
    }
    throw Error('服务返回的数据格式有误，原内容已保留')
  }

  finish(): Draft {
    const tail = this.buffer.trim()
    this.buffer = ''
    if (tail) this.consume(tail)
    if (this.errorMessage) throw Error(this.errorMessage)
    if (!this.draft) throw Error('服务返回的数据格式有误，原内容已保留')
    return this.draft
  }
}

// UI strings are derived from the operation. Translations and streamed labels never select behavior.
export type ImportActivity =
  | 'IDLE'
  | 'ANALYZING'
  | 'SAVING_INPUT'
  | 'STASHING'
  | 'OPENING'
  | 'DISCARDING'
  | 'REVIEWING'
  | 'IMPORTING'
  | 'READING'
  | 'CHECKING_TIME'
  | 'READING_SOURCE'
  | 'BREAKDOWN'
  | 'PLANNING'
  | 'ADJUSTING'
  | 'EDITING'
  | 'RESTORING'
  | 'CONFIRMING'
  | 'SAVING'

const ACTIVITIES: Record<ImportActivity, string> = {
  IDLE: '',
  ANALYZING: '正在识别',
  SAVING_INPUT: '正在保存输入',
  STASHING: '暂存中',
  OPENING: '正在打开草稿',
  DISCARDING: '正在移除',
  REVIEWING: '核对草稿',
  IMPORTING: '正在整理日程',
  READING: '正在读取日程',
  CHECKING_TIME: '核对可用时间',
  READING_SOURCE: '正在结合原文理解任务',
  BREAKDOWN: '正在拆解任务和估时',
  PLANNING: '正在规划各步时间',
  ADJUSTING: '正在修改这份预览',
  EDITING: '校验预览',
  RESTORING: '恢复上一版',
  CONFIRMING: '核对最新日程',
  SAVING: '正在保存'
}

export function activityLabel(activity: ImportActivity, stage: string, elapsed: number): string {
  if (activity === 'ANALYZING') return formatBusyLabel(stage || ACTIVITIES.ANALYZING, elapsed)
  return ACTIVITIES[activity]
}
