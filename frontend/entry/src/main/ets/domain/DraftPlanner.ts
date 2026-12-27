import type { Draft, Item, PlanRequest } from './Contracts'
import type { State, DraftRecord } from './State'
import type { ImportClient } from './ImportRequests'
import type { ImportActivity } from './ImportProgress'
import type { Solution, Solver } from './Horizon'
import { improve, solveChecked } from './Horizon'
import { copy } from './State'
import { needsReviewFor } from './SavedDrafts'
import { repeatSource, draftBlocks, draftItems, isManual, onlyUntimed, previewRequest } from './Draft'
import { validatePlan } from './Planner'
import { requireRule } from './Rules'
import { autoSteps } from './AutoSteps'
import { workingDraft, participate, workItems, planSummary } from './Dialogue'
import { activatePending, isTimePoint, needsTextParse, timeHint } from './Pending'
import { planFromSource } from './RawNotice'
import { windowLabel } from './Views'

function appointmentReply(draft: Draft, item: Item, zone: string): string {
  if (item.kind !== 'FIXED') return ''
  if (item.pendingTime) {
    const prefix = isTimePoint(item) ? '已按指定时间安排在 ' : '已保留 '
    return prefix + timeHint(item.pendingTime) + '。'
  }
  const block = draftBlocks(draft, item.id)[0]
  return block
    ? '已按指定时间安排在 ' + windowLabel({ startAt: block.startAt, endAt: block.endAt }, zone) + '。'
    : ''
}

export class DraftPlanner {
  private state: () => State
  private client: ImportClient
  private online: Solver
  private local: Solver
  private uid: () => string
  private clock: () => number

  constructor(
    state: () => State,
    client: ImportClient,
    local: Solver,
    uid: () => string,
    clock: () => number = Date.now
  ) {
    this.state = state
    this.client = client
    this.online = (request: PlanRequest) => client.plan(request)
    this.local = local
    this.uid = uid
    this.clock = clock
  }

  async propose(draft: Draft, record: DraftRecord): Promise<void> {
    draft.plan = null
    draft.planDeferred = false
    if (
      onlyUntimed(draft) ||
      (!draft.operations.length && !isManual(record)) ||
      draft.ambiguities.some((issue) => issue.blocking)
    )
      return
    const request = previewRequest(this.state(), draft, this.clock(), this.uid())
    try {
      const first = await solveChecked(request, this.online, this.local)
      await this.wider(draft, first)
    } catch (error) {
      if (!draft.operations.length) throw error
      draft.planDeferred = true
    }
  }

  private async wider(draft: Draft, solution: Solution): Promise<void> {
    const excluded = draft.planItemId
      ? solution.request.snapshot.items.filter((item) => item.id !== draft.planItemId).map((item) => item.id)
      : []
    const selected = await improve(
      solution,
      this.online,
      this.local,
      this.uid,
      () => this.state().schedule.revision === draft.baseRevision,
      excluded
    )
    draft.plan = selected.result
    draft.planDeferred = false
  }

  // Opening a draft never starts a new solve. Check the exact saved preview first.
  needsReview(record: DraftRecord): boolean {
    const draft = record.draft
    if (!draft || !needsReviewFor(record) || draft.ambiguities.some((issue) => issue.blocking)) return false
    const state = this.state()
    if (draft.baseRevision !== state.schedule.revision) return true
    if (!record.repeatedSource && repeatSource(state, record.hash)) return true
    if (!draft.plan) return !draft.planDeferred && !onlyUntimed(draft) && !!draft.operations.length
    try {
      validatePlan(previewRequest(state, draft, this.clock(), draft.plan.requestId), draft.plan)
      return false
    } catch (_) {
      return true
    }
  }

  // Return true if applying the draft will require the user's renewed approval.
  async review(draft: Draft, record: DraftRecord, newResponse = false): Promise<boolean> {
    const revision = this.state().schedule.revision
    if (onlyUntimed(draft)) {
      draft.plan = null
      const changed = draft.baseRevision !== revision
      draft.baseRevision = revision
      return changed
    }
    if (!draft.operations.length && !isManual(record)) {
      draft.plan = null
      return false
    }
    if (draft.ambiguities.some((issue) => issue.blocking)) return false
    if (
      !newResponse &&
      draft.planDeferred &&
      !draft.plan &&
      draft.operations.length &&
      draft.baseRevision === revision
    )
      return false
    if (draft.baseRevision === revision && draft.plan) {
      try {
        const request = previewRequest(this.state(), draft, this.clock(), draft.plan.requestId)
        validatePlan(request, draft.plan)
        if (newResponse) await this.wider(draft, { request, result: draft.plan, fallback: false })
        return false
      } catch (_) {
        // A stale preview is recomputed below and must be reviewed again.
      }
    }
    draft.baseRevision = revision
    await this.propose(draft, record)
    return true
  }

  private async breakdown(draft: Draft, ids?: string[]): Promise<number> {
    const schedule = this.state().schedule
    return autoSteps(
      schedule,
      draft,
      (item) => this.client.breakdown(item, schedule.preferences, this.uid()),
      this.clock(),
      ids
    )
  }

  private raw(record: DraftRecord, draft: Draft, item: Item): Promise<number> {
    return planFromSource(
      this.state(),
      record,
      draft,
      item,
      this.clock(),
      this.uid,
      (single, schedule, text, id) => this.client.refine(single, schedule, text, id)
    )
  }

  async whole(
    record: DraftRecord,
    include: string[],
    focus: string,
    progress: (action: ImportActivity) => void
  ): Promise<Draft> {
    const now = this.clock()
    const items = workItems(this.state()).filter(
      (item) => (!focus || item.id === focus) && (!item.pendingTime || include.includes(item.id))
    )
    requireRule(items.length, '请先选择需要规划的任务')
    const rawIds = items
      .filter((item) => include.includes(item.id) && needsTextParse(item))
      .map((item) => item.id)
    const draft = workingDraft(
      this.state(),
      items,
      this.uid(),
      true,
      include.filter((id) => !rawIds.includes(id)),
      focus,
      now
    )
    let added = 0
    if (rawIds.length) {
      progress('READING_SOURCE')
      for (const id of rawIds) {
        const item = draftItems(draft).find((candidate) => candidate.id === id)
        if (item) added += await this.raw(record, draft, item)
      }
    }
    progress('BREAKDOWN')
    added += await this.breakdown(draft)
    const preferences = this.state().schedule.preferences
    for (const item of draftItems(draft)) if (!item.estimatedMinutes) participate(item, preferences, now)
    progress('PLANNING')
    await this.propose(draft, record)
    const exact = items.length === 1 ? appointmentReply(draft, draftItems(draft)[0], preferences.timezone) : ''
    const user = focus ? '只规划「' + items[0].title + '」' : '结合我的日程规划未来的时间'
    const assistant =
      exact ||
      (added ? '已拆出 ' + added + ' 个步骤。' : '') +
        planSummary(draft.plan) +
        ' 已确定的安排、课程和锁定时段保持不变。'
    draft.conversation = (draft.conversation ?? []).concat([{ user, assistant }]).slice(-12)
    return draft
  }

  async planItem(record: DraftRecord, id: string, progress: (action: ImportActivity) => void): Promise<Draft> {
    requireRule(record.draft, '请先打开草稿')
    const draft = copy(record.draft)
    const item = draftItems(draft).find((candidate) => candidate.id === id)
    requireRule(item && ['FLEXIBLE', 'PROJECT'].includes(item.kind), '请选择要规划的任务')
    const now = this.clock()
    const preferences = this.state().schedule.preferences
    let added = 0
    if (needsTextParse(item)) {
      progress('READING_SOURCE')
      added = await this.raw(record, draft, item)
    } else activatePending(item, preferences.timezone, now)
    if (!added) {
      progress('BREAKDOWN')
      added = await this.breakdown(draft, [id])
    }
    const target = draftItems(draft).find((candidate) => candidate.id === id) ?? item
    participate(target, preferences, now)
    draft.draftRevision++
    draft.baseRevision = this.state().schedule.revision
    progress('PLANNING')
    await this.propose(draft, record)
    const assistant =
      appointmentReply(draft, target, preferences.timezone) ||
      (added ? '已将「' + target.title + '」拆为 ' + added + ' 步。' : '按现有工作量安排。') +
        planSummary(draft.plan)
    draft.conversation = (draft.conversation ?? [])
      .concat([{ user: '自动规划「' + target.title + '」', assistant }])
      .slice(-12)
    return draft
  }
}
