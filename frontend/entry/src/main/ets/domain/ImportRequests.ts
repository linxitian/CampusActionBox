import type { Draft, Item, PlanRequest, PlanResult, Preferences, Snapshot, BreakdownResult } from './Contracts'
import type { State, DraftRecord } from './State'
import { snapshot, copy } from './State'
import { onlyUntimed } from './Draft'
import { upgradePreview } from './Pending'
import { calibrate } from './Calibration'
import { requireRule } from './Rules'
import type { ImportStage } from './ImportProgress'
import { CancelHandle, visibleImportStage, stageLabel } from './ImportProgress'

export interface ImportClient {
  hash(record: DraftRecord): Promise<string>
  analyze(
    record: DraftRecord,
    schedule: Snapshot,
    id: string,
    onStage?: (stage: ImportStage) => void,
    cancel?: CancelHandle
  ): Promise<Draft>
  refine(draft: Draft, schedule: Snapshot, instruction: string, id: string): Promise<Draft>
  plan(request: PlanRequest): Promise<PlanResult>
  breakdown(item: Item, preferences: Preferences, id: string): Promise<BreakdownResult>
}

export interface RecognitionResult {
  draft: Draft
  hash: string
  calibrated: boolean
  revision: number
}

export class Recognition {
  private cancelHandle = new CancelHandle()
  private timer = -1
  private stage: (value: string) => void
  private elapsed: (seconds: number) => void

  constructor(stage: (label: string) => void, elapsed: (seconds: number) => void) {
    this.stage = stage
    this.elapsed = elapsed
  }

  start(): void {
    const start = Date.now()
    this.stage(stageLabel('SAVING'))
    this.timer = setInterval(() => this.elapsed(Math.max(0, Math.floor((Date.now() - start) / 1000))), 1000)
  }

  finish(): void {
    if (this.timer >= 0) clearInterval(this.timer)
    this.timer = -1
    this.elapsed(0)
  }

  cancel(): void {
    this.finish()
    this.cancelHandle.cancel()
  }

  async run(
    client: ImportClient,
    record: DraftRecord,
    state: () => State,
    uid: () => string
  ): Promise<RecognitionResult | null> {
    if (this.cancelHandle.cancelled) return null
    const hash = await client.hash(record)
    if (this.cancelHandle.cancelled) return null
    const request = snapshot(state(), Date.now())
    const requestId = uid()
    this.stage(stageLabel('RECOGNIZING'))
    const draft = await client.analyze(
      record,
      request,
      requestId,
      (stage) => {
        const shown = visibleImportStage(stage)
        if (shown && !this.cancelHandle.cancelled) this.stage(shown.label)
      },
      this.cancelHandle
    )
    if (this.cancelHandle.cancelled) return null
    requireRule(
      draft.baseRevision === request.revision && (!draft.plan || draft.plan.requestId === requestId),
      '识别版本不匹配，请重试'
    )
    upgradePreview(state(), draft, uid)
    const calibrated = calibrate(state(), draft)
    if (
      !onlyUntimed(draft) &&
      (calibrated ||
        (!draft.plan && draft.operations.length && !draft.ambiguities.some((issue) => issue.blocking)))
    )
      this.stage(stageLabel('PLANNING'))
    return { draft, hash, calibrated, revision: request.revision }
  }
}

export async function requestAdjustment(
  client: ImportClient,
  original: Draft,
  schedule: Snapshot,
  instruction: string,
  requestId: string
): Promise<Draft> {
  const input = copy(original)
  // An unrelated change invalidates the old plan. Each target still carries its own revision.
  if (input.baseRevision !== schedule.revision) {
    input.baseRevision = schedule.revision
    input.plan = null
  }
  const result = await client.refine(input, schedule, instruction.trim(), requestId)
  requireRule(
    result.id === input.id &&
      result.baseRevision === input.baseRevision &&
      result.draftRevision === input.draftRevision + 1 &&
      (result.replyOnly || !result.plan || result.plan.requestId === requestId),
    '草稿已变化，未应用旧结果'
  )
  if (!result.replyOnly) return result
  requireRule(result.conversation?.length, '没有收到有效答复')
  // A question can only append dialogue, even when the server returns a different plan.
  const reply = copy(original)
  reply.draftRevision = result.draftRevision
  reply.conversation = copy(result.conversation)
  reply.replyOnly = true
  return reply
}
