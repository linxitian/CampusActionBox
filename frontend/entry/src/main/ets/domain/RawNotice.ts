import type { Draft, DraftOperation, Item, Snapshot, UpsertItem, UpsertStep } from './Contracts'
import type { DraftRecord, State } from './State'
import { copy, snapshot } from './State'
import { adoptAppointment, draftItems, draftSteps } from './Draft'
import { activatePending, needsTextParse, preserveRawPoint, sourceTextOf } from './Pending'
import { localInput, parseTime } from './Views'

export type RefineNotice = (draft: Draft, schedule: Snapshot, text: string, id: string) => Promise<Draft>

// Text can be incomplete during autosave. Both submit paths parse it before hashing or sending.
export function resolveReference(record: DraftRecord, zone: string): number | null {
  if (record.referenceText === undefined) return record.referenceAt
  return record.referenceText.trim() ? parseTime(record.referenceText, zone) : null
}

function singleItemDraft(draft: Draft, item: UpsertItem, revision: number): Draft {
  const steps = draft.operations.filter(
    (op) => op.op === 'UPSERT_STEP' && (op as UpsertStep).value.itemId === item.value.id
  ) as UpsertStep[]
  const ids = new Set(steps.map((op) => op.value.id))
  const operations: DraftOperation[] = [copy(item), ...copy(steps)]
  return {
    id: draft.id,
    baseRevision: revision,
    draftRevision: draft.draftRevision,
    operations,
    dependencies: copy(
      draft.dependencies.filter((edge) => ids.has(edge.predecessorId) && ids.has(edge.successorId))
    ),
    dependencyReplaceItemIds: steps.length ? [item.value.id] : [],
    ambiguities: [],
    plan: null,
    summary: draft.summary
  }
}

function adoptTask(draft: Draft, item: UpsertItem, response: Draft): number | null {
  if (adoptAppointment(draft, item, response)) return 0
  const task = draftItems(response).find((candidate) => candidate.id === item.value.id)
  if (!task || !['FLEXIBLE', 'PROJECT'].includes(task.kind) || task.pendingTime) return null
  item.value = copy(task)
  if (draftSteps(draft, task.id).length) return 0
  const added = response.operations.filter(
    (op) => op.op === 'UPSERT_STEP' && (op as UpsertStep).value.itemId === task.id
  ) as UpsertStep[]
  if (!added.length) return 0
  const ids = new Set(added.map((op) => op.value.id))
  for (const op of added) draft.operations.push(copy(op))
  const dependencies = response.dependencies.filter(
    (edge) => ids.has(edge.predecessorId) && ids.has(edge.successorId)
  )
  draft.dependencies.push(...copy(dependencies))
  if (!draft.dependencyReplaceItemIds.includes(task.id)) draft.dependencyReplaceItemIds.push(task.id)
  return added.length
}

export async function planFromSource(
  state: State,
  record: DraftRecord,
  draft: Draft,
  item: Item,
  now: number,
  uid: () => string,
  refine: RefineNotice
): Promise<number> {
  const zone = state.schedule.preferences.timezone
  const source = state.sources.find((entry) => entry.id === state.sourceIds[item.id])
  const published = source ? source.referenceAt : record.referenceAt
  const created = source
    ? source.kind === 'TEXT'
      ? source.time
      : undefined
    : record.images.length
      ? undefined
      : record.createdAt
  const reference = published ?? created
  const raw = sourceTextOf(item).slice(0, 1500)
  const op = draft.operations.find(
    (entry) => entry.op === 'UPSERT_ITEM' && (entry as UpsertItem).value.id === item.id
  ) as UpsertItem | undefined

  if (raw && op && needsTextParse(item)) {
    const single = singleItemDraft(draft, op, state.schedule.revision)
    const label = published ? '通知发布时间' : '原文记录时间'
    const note = reference ? '（' + label + '：' + localInput(reference, zone) + '）' : ''
    const prompt =
      '结合原文中的日期、时间段、截止时间、地点、预计用时和关联课程等信息补全第 1 项并自动规划' +
      note +
      '：' +
      raw
    let response: Draft | undefined
    try {
      response = await refine(single, snapshot(state, now), prompt, uid())
    } catch (_) {
      // The local fallback below uses the same publication date as the model.
    }
    if (
      response &&
      response.id === single.id &&
      response.baseRevision === single.baseRevision &&
      response.draftRevision === single.draftRevision + 1 &&
      !response.replyOnly
    ) {
      const added = adoptTask(draft, op, response)
      if (added !== null) return added
    }
    if (reference && preserveRawPoint(draft, item, zone, reference, now, uid())) return 0
  }
  activatePending(item, zone, reference)
  return 0
}
