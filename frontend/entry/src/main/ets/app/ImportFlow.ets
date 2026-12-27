import { Model, uuid, action } from './Model'
import { snapshot, copy, DraftRecord, State, Action } from '../domain/State'
import { Draft, Item, Ambiguity } from '../domain/Contracts'
import { repeatSource, confirmDraft, changedTargets, draftItems, DiffRow } from '../domain/Draft'
import { devicePlan } from '../data/Device'
import { DraftSession } from '../data/DraftSession'
import { DraftPlanner } from '../domain/DraftPlanner'
import { requireRule } from '../domain/Rules'
import {
  capturePreview,
  acceptedPreview,
  supplementItems,
  confirmationSummary,
  savedRows,
  canResumeWithoutPrompt,
  revisedInput,
  nonempty,
  priorPreview,
  unusedImages
} from '../domain/SavedDrafts'
import { workingDraft, remember, threadKey } from '../domain/Dialogue'
import { textDraft, upgradePreview } from '../domain/Pending'
import { resolveReference } from '../domain/RawNotice'
import { Recognition, requestAdjustment } from '../domain/ImportRequests'
import { ImportActivity, activityLabel } from '../domain/ImportProgress'

export function blankRecord(): DraftRecord {
  const now = Date.now()
  return {
    id: uuid(),
    text: '',
    images: [],
    referenceAt: null,
    hash: '',
    draft: null,
    previous: null,
    version: 0,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now
  }
}

@ObservedV2
export class ImportFlow {
  vm: Model
  @Trace record: DraftRecord = blankRecord()
  @Trace private activity: ImportActivity = 'IDLE'
  @Trace private stage: string = ''
  @Trace elapsed: number = 0
  @Trace canCancel: boolean = false
  @Trace error: string = ''
  @Trace instruction: string = ''
  @Trace highlights: string[] = []
  @Trace changed: boolean = false
  @Trace needsReview: boolean = false
  private session: DraftSession
  private planner: DraftPlanner
  private recognition?: Recognition
  private generation: number = 0

  constructor(vm: Model) {
    this.vm = vm
    this.session = new DraftSession(
      (): DraftRecord => this.record,
      (record: DraftRecord): void => {
        this.record = record
      },
      (list: DraftRecord[]): void => {
        this.vm.drafts = list
      }
    )
    this.planner = new DraftPlanner((): State => this.vm.data, vm.client, devicePlan, uuid)
  }

  @Computed
  get busy(): boolean {
    return this.activity !== 'IDLE'
  }

  @Computed
  get busyLabel(): string {
    return activityLabel(this.activity, this.stage, this.elapsed)
  }

  @Computed
  get draft(): Draft | null {
    return this.record.draft
  }
  @Computed
  get items(): Item[] {
    return this.draft ? draftItems(this.draft) : []
  }
  @Computed
  get rows(): DiffRow[] {
    return savedRows(this.vm.data, this.record)
  }
  @Computed
  get blocked(): boolean {
    return !!this.draft?.ambiguities.some((q: Ambiguity) => q.blocking)
  }

  load(record?: DraftRecord): void {
    this.session.reset(record)
    this.generation++
    this.abortActive()
    this.record = record ? copy(record) : blankRecord()
    this.error = ''
    this.instruction = record?.pendingInstruction ?? ''
    this.activity = 'IDLE'
    this.stage = ''
    this.changed = false
    this.needsReview = false
    this.highlights = []
  }

  private abortActive(): void {
    this.recognition?.cancel()
    this.recognition = undefined
    this.canCancel = false
  }

  cancelAnalyze(): void {
    if (!this.canCancel) return
    this.generation++
    this.abortActive()
    this.activity = 'IDLE'
    this.stage = ''
    this.error = ''
    this.vm.notify('已取消识别，输入已保留')
  }

  input(text: string, images: string[], ref: number | null): void {
    if (
      this.busy ||
      (text === this.record.text &&
        ref === this.record.referenceAt &&
        JSON.stringify(images) === JSON.stringify(this.record.images))
    )
      return
    const next = revisedInput(this.record, blankRecord(), text, images, ref)
    if (next.id !== this.record.id) {
      this.load()
      this.vm.notify('已另存新输入，原预览在「暂存的草稿」中')
    }
    this.record = next
    this.error = ''
    this.autosave()
  }

  async beginImport(): Promise<void> {
    if (this.busy) return
    this.activity = 'SAVING_INPUT'
    try {
      await this.save()
      this.load()
      this.vm.go('import')
    } catch (e) {
      this.vm.failure(e as Error)
    } finally {
      this.activity = 'IDLE'
    }
  }

  private autosave(): void {
    this.session.schedule(
      (): Promise<void> => this.save(),
      (error: Error): void => {
        this.error = error.message
      }
    )
  }

  editInstruction(value: string): void {
    if (this.busy || value === this.instruction) return
    this.instruction = value
    // Keep the text reactive without copying a full plan on every keystroke.
    this.record.pendingInstruction = value
    this.autosave()
  }

  reference(value: string): void {
    if (this.busy || value === this.record.referenceText) return
    if (this.record.status === 'READY' && this.record.draft) {
      const next = revisedInput(
        this.record,
        blankRecord(),
        this.record.text,
        this.record.images,
        this.record.referenceAt
      )
      this.load()
      this.record = next
    }
    const next = copy(this.record)
    next.referenceText = value
    this.record = next
    this.autosave()
  }

  async save(explicit: boolean = false): Promise<void> {
    if (this.vm.repo) await this.session.save(this.vm.repo, explicit)
  }

  async stash(): Promise<void> {
    if (this.busy || !nonempty(this.record)) return
    this.activity = 'STASHING'
    try {
      requireRule(this.vm.repo, '请等待应用完成启动')
      await this.session.stash(this.vm.repo)
      this.load()
      this.vm.path.clear()
      this.vm.notify('已保存到「暂存的草稿」', '', 'drafts')
    } catch (e) {
      this.error = (e as Error).message
    } finally {
      this.activity = 'IDLE'
    }
  }

  async openDraft(id: string): Promise<void> {
    if (this.busy) return
    this.activity = 'OPENING'
    try {
      await this.save()
      const saved = await this.vm.repo?.getDraft(id)
      if (!saved) {
        await this.vm.refresh()
        this.vm.notify('草稿已处理')
        return
      }
      this.load(saved)
      const atImport = this.vm.path.getAllPathName().slice(-1)[0] === 'import'
      if (canResumeWithoutPrompt(saved)) {
        await this.resume()
      } else if (!atImport) this.vm.go('import')
    } catch (e) {
      this.vm.failure(e as Error)
      if (!this.vm.path.size()) this.vm.go('import')
    } finally {
      this.activity = 'IDLE'
    }
  }

  async discardDraft(id: string): Promise<void> {
    if (this.busy || !this.vm.repo) return
    this.activity = 'DISCARDING'
    try {
      const row = await this.session.discard(this.vm.repo, id)
      if (row) {
        if (id === this.record.id) this.load()
        await this.releaseImages(row)
        this.vm.notify('已移除草稿')
      }
    } catch (e) {
      this.vm.failure(e as Error)
    } finally {
      this.activity = 'IDLE'
    }
  }

  private async releaseImages(record: DraftRecord): Promise<void> {
    const paths = unusedImages(this.vm.data, this.vm.drafts, record)
    for (const path of paths) {
      try {
        await this.vm.client.removeImage(path)
      } catch (_) {
        this.vm.notify('部分原图未能移除，可在数据与隐私中清理')
      }
    }
  }

  async resume(saved?: DraftRecord): Promise<void> {
    if (this.busy) return
    if (saved) this.load(saved)
    if (!this.record.draft) return
    if (this.record.status !== 'READY') {
      await this.save()
      const prior = priorPreview(this.record, blankRecord())
      if (!prior.hash && (prior.images.length || prior.text)) prior.hash = await this.vm.client.hash(prior)
      if (prior.id !== this.record.id) this.load()
      this.record = prior
      await this.save()
    }
    const draft = copy(this.record.draft)
    if (draft) {
      const upgraded = upgradePreview(this.vm.data, draft, uuid)
      this.activity = 'REVIEWING'
      try {
        // Opening a finished draft is read-only. Do not silently replan,
        // rewrite timestamps or reset the conversation on a list tap.
        if (upgraded) {
          const record = copy(this.record)
          record.draft = draft
          capturePreview(this.vm.data, record, Date.now())
          this.record = record
          await this.save()
        }
        this.needsReview = this.planner.needsReview(this.record)
      } catch (e) {
        this.error = (e as Error).message || '当前日程已更改，原草稿仍保留'
      } finally {
        this.activity = 'IDLE'
      }
    }
    this.vm.go('preview')
  }

  private prepareInput(): boolean {
    if (this.busy || (!this.record.text.trim() && !this.record.images.length)) return false
    try {
      const reference = resolveReference(this.record, this.vm.zone)
      this.input(this.record.text, this.record.images, reference)
      return true
    } catch (error) {
      this.error = (error as Error).message
      return false
    }
  }

  async simple(): Promise<void> {
    const text = this.record.text.trim()
    if (!this.prepareInput()) return
    this.activity = 'IMPORTING'
    this.error = ''
    const generation = this.generation
    try {
      await this.save()
      const hash = await this.vm.client.hash(this.record)
      const draft = textDraft(this.vm.data, text, uuid(), uuid(), this.record.images.length)
      if (generation !== this.generation) return
      const next = copy(this.record)
      next.hash = hash
      next.repeatedSource = repeatSource(this.vm.data, hash)
      next.keepSourceImage = !!next.images.length
      this.record = next
      await this.accept(draft, !!this.draft)
      this.changed = false
      if (this.vm.path.getAllPathName().slice(-1)[0] !== 'preview') this.vm.go('preview')
    } catch (e) {
      if (generation === this.generation) this.error = (e as Error).message || '请检查输入'
    } finally {
      if (generation === this.generation) this.activity = 'IDLE'
    }
  }

  async supplement(target: string | string[] = ''): Promise<boolean> {
    if (this.busy) return false
    const items = supplementItems(this.vm.data, target)
    if (!items.length) return false
    this.activity = 'SAVING_INPUT'
    try {
      await this.save()
      this.load()
      this.record.manualPlan = false
      this.record.supplement = true
      this.activity = 'READING'
      const draft = workingDraft(this.vm.data, items, uuid())
      await this.planner.propose(draft, this.record)
      // Merely reading a saved item should not create another draft.
      await this.accept(draft, false, false)
      this.vm.go('preview')
      return true
    } catch (e) {
      this.vm.failure(e as Error)
      return false
    } finally {
      this.activity = 'IDLE'
    }
  }

  private async accept(draft: Draft, remember: boolean, persist: boolean = true): Promise<void> {
    const prior = this.record
    const next = acceptedPreview(
      this.vm.data,
      prior,
      draft,
      Date.now(),
      remember,
      this.activity === 'ADJUSTING'
    )
    this.record = next
    if (persist) {
      try {
        await this.save()
      } catch (error) {
        // A failed write must leave the prior preview and pending instruction available.
        if (this.record.id === prior.id && this.record.version === prior.version) this.record = prior
        throw error as Error
      }
    } else this.session.reset(next)
    this.needsReview = false
  }

  async analyze(): Promise<void> {
    if (!this.prepareInput()) return
    const generation = this.generation
    const request = new Recognition(
      (stage: string): void => {
        this.stage = stage
      },
      (seconds: number): void => {
        this.elapsed = seconds
      }
    )
    this.recognition = request
    this.activity = 'ANALYZING'
    this.canCancel = true
    this.error = ''
    request.start()
    try {
      await this.save()
      if (generation !== this.generation) return
      const result = await request.run(this.vm.client, this.record, (): State => this.vm.data, uuid)
      if (!result || generation !== this.generation) return
      const updated = await this.planner.review(result.draft, this.record, true)
      if (generation !== this.generation) return
      this.canCancel = false
      const next = copy(this.record)
      next.hash = result.hash
      next.repeatedSource = repeatSource(this.vm.data, result.hash)
      next.keepSourceImage = false
      this.record = next
      await this.accept(result.draft, false)
      if (generation !== this.generation) return
      this.changed = updated && !result.calibrated && result.draft.baseRevision !== result.revision
      if (this.vm.path.getAllPathName().slice(-1)[0] === 'import') this.vm.go('preview')
      else this.vm.notify('导入预览已保存')
    } catch (error) {
      if (generation !== this.generation) return
      this.error = (error as Error).message || '识别未完成，请重试'
      const saved = copy(this.record)
      saved.status = 'FAILED'
      this.record = saved
      try {
        await this.save()
      } catch (saveError) {
        if (generation === this.generation) this.error += '。草稿保存失败，' + (saveError as Error).message
      }
    } finally {
      if (generation === this.generation) {
        request.finish()
        this.recognition = undefined
        this.canCancel = false
        this.activity = 'IDLE'
        this.stage = ''
      }
    }
  }

  async whole(include: string[] = [], instruction: string = '', focus: string = ''): Promise<void> {
    if (this.busy) return
    this.activity = 'SAVING_INPUT'
    try {
      await this.save()
      this.load()
      this.record.manualPlan = true
      this.activity = 'CHECKING_TIME'
      const draft = await this.planner.whole(this.record, include, focus, (activity: ImportActivity): void => {
        this.activity = activity
      })
      await this.accept(draft, false)
      this.vm.go('preview')
      if (instruction.trim()) {
        this.activity = 'IDLE'
        this.instruction = instruction.trim()
        await this.adjust()
      }
    } catch (error) {
      this.vm.failure(error as Error)
    } finally {
      this.activity = 'IDLE'
    }
  }

  async forgetConversation(): Promise<void> {
    if (!this.draft || this.busy) return
    const draft = copy(this.draft)
    draft.conversation = []
    const key = threadKey(draft)
    this.activity = 'SAVING'
    try {
      if (key) await this.vm.local((s: State) => remember(s, key, []))
      draft.draftRevision++
      this.record.pendingInstruction = ''
      await this.accept(draft, false)
      this.highlights = []
      this.instruction = ''
      this.vm.notify('已清除本次对话，预览内容保留')
    } catch (e) {
      this.vm.failure(e as Error)
    } finally {
      this.activity = 'IDLE'
    }
  }

  async planItem(id: string): Promise<void> {
    if (!this.draft || this.busy) return
    this.error = ''
    try {
      const draft = await this.planner.planItem(this.record, id, (activity: ImportActivity): void => {
        this.activity = activity
      })
      await this.accept(draft, true)
    } catch (error) {
      this.error = (error as Error).message
    } finally {
      this.activity = 'IDLE'
    }
  }

  async adjust(showReply?: () => void): Promise<void> {
    if (this.busy || !this.draft || !this.instruction.trim()) return
    const old = copy(this.draft)
    const generation = this.generation
    this.activity = 'ADJUSTING'
    this.error = ''
    try {
      await this.save()
      const schedule = snapshot(this.vm.data, Date.now())
      const draft = await requestAdjustment(this.vm.client, old, schedule, this.instruction, uuid())
      if (generation !== this.generation) return
      if (draft.replyOnly) {
        const next = copy(this.record)
        requireRule(next.draft && draft.conversation?.length, '没有收到有效答复')
        next.draft.conversation = copy(draft.conversation)
        next.draft.draftRevision = draft.draftRevision
        next.pendingInstruction = ''
        this.record = next
        this.instruction = ''
        this.highlights = []
        await this.save()
        if (showReply) showReply()
        return
      }
      await this.planner.review(draft, this.record, true)
      if (generation !== this.generation) return
      this.changed = draft.baseRevision !== schedule.revision
      this.highlights = changedTargets(old, draft, this.vm.schedule.blocks)
      await this.accept(draft, true)
      this.instruction = ''
    } catch (e) {
      if (generation === this.generation) this.error = (e as Error).message || '未能调整，原预览仍保留'
    } finally {
      if (generation === this.generation) this.activity = 'IDLE'
    }
  }

  async modify(mutation: (draft: Draft) => void, calculate: boolean = true): Promise<boolean> {
    if (!this.draft || this.busy) return false
    this.activity = 'EDITING'
    this.error = ''
    try {
      const draft = copy(this.draft)
      mutation(draft)
      draft.draftRevision++
      draft.baseRevision = this.vm.schedule.revision
      if (calculate) await this.planner.propose(draft, this.record)
      await this.accept(draft, true)
      this.highlights = []
      this.changed = false
      return true
    } catch (e) {
      this.error = (e as Error).message || '请检查填写的内容'
      this.vm.notify(this.error)
      return false
    } finally {
      this.activity = 'IDLE'
    }
  }

  async previous(): Promise<void> {
    if (!this.record.previous || this.busy || !this.draft) return
    const draft = copy(this.record.previous)
    draft.draftRevision = this.draft.draftRevision + 1
    this.activity = 'RESTORING'
    try {
      this.changed = await this.planner.review(draft, this.record)
      await this.accept(draft, false)
      this.highlights = []
      this.error = ''
    } catch (e) {
      this.error = (e as Error).message
    } finally {
      this.activity = 'IDLE'
    }
  }

  async discard(): Promise<void> {
    if (this.busy) return
    this.activity = 'DISCARDING'
    try {
      requireRule(this.vm.repo, '请等待应用完成启动')
      const old = (await this.session.discard(this.vm.repo, this.record.id)) ?? this.record
      await this.releaseImages(old)
      this.load()
      this.vm.path.clear()
      this.vm.notify('已取消，原日程未改变')
    } catch (err) {
      this.vm.failure(err as Error)
    } finally {
      this.activity = 'IDLE'
    }
  }

  async confirm(): Promise<void> {
    if (this.busy || !this.draft || this.blocked) return
    this.activity = 'CONFIRMING'
    this.error = ''
    try {
      await this.save(true)
      const draft = copy(this.draft)
      const repeated = repeatSource(this.vm.data, this.record.hash)
      if (
        (await this.planner.review(draft, this.record)) ||
        this.needsReview ||
        (!this.record.repeatedSource && repeated)
      ) {
        const next = copy(this.record)
        next.repeatedSource = repeated
        draft.draftRevision++
        next.draft = draft
        capturePreview(this.vm.data, next, Date.now())
        this.record = next
        await this.save(true)
        this.needsReview = false
        this.changed = true
        return
      }
      const record = copy(this.record)
      const summary = confirmationSummary(this.vm.data, record, draft)
      const command = action(
        this.vm.data,
        record.manualPlan ? 'MANUAL_PLAN' : 'IMPORT',
        summary.description,
        record.id,
        record.manualPlan ? 'MANUAL' : 'INITIAL'
      )
      command.draftId = record.id
      command.draftVersion = record.version
      if (draft.plan) command.plan = draft.plan
      this.activity = 'SAVING'
      const ok = await this.vm.commit(
        command,
        (state: State, cmd: Action) => confirmDraft(state, cmd, record),
        false
      )
      if (!ok) return
      this.vm.path.clear()
      this.vm.notify(summary.message, command.id, summary.route || command.id)
      this.load()
      await this.releaseImages(record)
    } catch (e) {
      this.error = (e as Error).message || '预览已过期，请重新核对'
    } finally {
      this.activity = 'IDLE'
    }
  }
}
