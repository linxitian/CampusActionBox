import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DB, now, start } from './db.mjs'
import { DraftSession } from '../../frontend/entry/src/main/ets/data/DraftSession.ts'
import { Recognition, requestAdjustment } from '../../frontend/entry/src/main/ets/domain/ImportRequests.ts'
import { DraftPlanner } from '../../frontend/entry/src/main/ets/domain/DraftPlanner.ts'
import { activityLabel } from '../../frontend/entry/src/main/ets/domain/ImportProgress.ts'
import { offline } from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import { emptyState, newItem, snapshot } from '../../frontend/entry/src/main/ets/domain/State.ts'
import { textDraft, isTimePoint } from '../../frontend/entry/src/main/ets/domain/Pending.ts'
import { workingDraft } from '../../frontend/entry/src/main/ets/domain/Dialogue.ts'

function record(id) {
  return {
    id,
    text: '报告',
    images: [],
    referenceAt: null,
    hash: '',
    draft: null,
    previous: null,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    version: 0
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('a save in flight merges versions only and never replaces another draft', async () => {
  const repo = await start()
  let current = record('first')
  let rows = []
  const session = new DraftSession(
    () => current,
    (row) => {
      current = row
    },
    (list) => {
      rows = list
    }
  )
  const began = deferred()
  const unlock = deferred()
  const slow = {
    async saveDraft(row, version) {
      began.resolve()
      await unlock.promise
      await repo.saveDraft(row, version)
    },
    drafts: () => repo.drafts()
  }
  const first = session.save(slow)
  await began.promise
  current.text = '最新报告'
  const next = session.save(repo)
  unlock.resolve()
  await Promise.all([first, next])
  assert.equal(current.version, 2)
  assert.equal(rows[0].text, '最新报告')
  await session.stash(repo)
  assert.equal(current.version, 2)
  current.text = '第三次修改'
  const queued = session.save(repo)
  current = record('second')
  session.reset()
  await queued
  await session.save(repo)
  assert.equal(current.version, 1)
  assert.equal((await repo.getDraft('first')).text, '最新报告')
  const removed = await session.discard(repo, 'first')
  assert.equal(removed.status, 'CANCELLED')
  assert.deepEqual(
    rows.map((row) => row.id),
    ['second']
  )
})

test('failed writes reject the caller and a retry can still persist the same draft', async () => {
  const db = new DB()
  const repo = await start(db)
  let current = record('retry')
  const session = new DraftSession(
    () => current,
    (value) => {
      current = value
    },
    () => {}
  )
  db.fail = 'INSERT INTO import_drafts'
  await assert.rejects(session.save(repo), /injected fault/)
  assert.equal(current.version, 0)
  db.fail = ''
  await session.stash(repo)
  assert.equal(current.version, 1)
  assert.equal((await repo.getDraft(current.id)).text, current.text)
})

test('cancellation stops late stages and results even if a client ignores the signal', async () => {
  const state = emptyState(now)
  const stages = []
  const request = new Recognition(
    (label) => stages.push(label),
    () => {}
  )
  const entered = deferred()
  const finish = deferred()
  const client = {
    hash: async () => 'hash',
    async analyze(_record, _schedule, _id, stage, cancel) {
      entered.resolve()
      await finish.promise
      assert.equal(cancel.cancelled, true)
      stage({ id: 'UNDERSTANDING', label: '迟到的结果' })
      return textDraft(state, 'A', 'draft', 'a')
    }
  }
  request.start()
  const pending = request.run(
    client,
    record('a'),
    () => state,
    () => 'req'
  )
  await entered.promise
  request.cancel()
  finish.resolve()
  assert.equal(await pending, null)
  assert.deepEqual(stages, ['保存输入', '正在识别'])
  assert.equal(activityLabel('IDLE', '旧文案', 20), '')
  assert.equal(activityLabel('ANALYZING', '识别中', 3), '识别中 · 3s')
  assert.equal(activityLabel('ADJUSTING', '识别中', 3), '正在修改这份预览')
})

test('a reply can append dialogue but cannot silently replace a manual plan or the original input', async () => {
  const state = emptyState(now)
  const original = textDraft(state, '开会', 'preview', 'a')
  original.plan = { requestId: 'handpicked', operations: [{ blockId: 'kept' }] }
  const before = structuredClone(original)
  state.schedule.revision++
  const client = {
    async refine(input, schedule, instruction) {
      assert.equal(instruction, '为什么')
      assert.equal(input.baseRevision, schedule.revision)
      assert.equal(input.plan, null)
      return {
        ...input,
        operations: [],
        draftRevision: 2,
        replyOnly: true,
        conversation: [{ user: '为什么', assistant: '说明' }]
      }
    }
  }
  const reply = await requestAdjustment(client, original, snapshot(state, now), ' 为什么 ', 'q')
  assert.deepEqual(reply.plan, before.plan)
  assert.deepEqual(reply.operations, before.operations)
  assert.equal(reply.draftRevision, 2)
  assert.equal(reply.conversation[0].assistant, '说明')
  assert.deepEqual(original, before)
  client.refine = async () => ({ ...original, draftRevision: 2 })
  await assert.rejects(requestAdjustment(client, original, snapshot(state, now), '改名', 'q'), /草稿已变化/)
})

test('offline planning from a raw preview and a saved task use the same reference for deadlines and points', async () => {
  const unavailable = async () => {
    throw Error('offline')
  }
  for (const deadline of [true, false]) {
    const state = emptyState(now)
    const client = { refine: unavailable, breakdown: unavailable, plan: unavailable }
    const planner = new DraftPlanner(
      () => state,
      client,
      async (req) => offline(req),
      () => 'plan',
      () => now
    )
    const raw = record('notice')
    raw.referenceAt = Date.parse('2026-11-29T15:00:00+08:00')
    raw.text = deadline ? '明天上午十点前交作业' : '明天上午十点交作业'
    raw.draft = textDraft(state, raw.text, 'draft', 'a')
    const direct = await planner.planItem(raw, 'a', () => {})
    state.schedule.items.push(raw.draft.operations[0].value)
    state.sources.push({ id: 'source', kind: 'TEXT', referenceAt: raw.referenceAt, time: now })
    state.sourceIds.a = 'source'
    const saved = await planner.whole({ ...record('again'), manualPlan: true }, ['a'], 'a', () => {})
    for (const draft of [direct, saved]) {
      const item = draft.operations[0].value
      assert.equal(item.id, 'a')
      if (deadline) {
        assert.equal(item.deadlineAt, '2026-11-30T02:00:00.000Z')
        assert.ok(draft.plan)
      } else {
        assert.ok(isTimePoint(item))
        assert.equal(item.pendingTime.localDate, '2026-11-30')
        assert.equal(item.pendingTime.startMinute, 600)
        assert.equal(draft.plan, null)
      }
    }
    assert.equal(state.schedule.items[0].kind, 'FLEXIBLE')
  }
})

test('a valid preview survives review without another solve, stale revisions require review', async () => {
  const state = emptyState(now)
  const task = newItem('task', '实验', 'FLEXIBLE', state.schedule.preferences)
  task.estimatedMinutes = task.remainingMinutes = 60
  state.schedule.items.push(task)
  const draft = workingDraft(state, [task], 'preview', true, [], 'task', now)
  const source = { ...record('manual'), draft, manualPlan: true }
  let calls = 0
  const planner = new DraftPlanner(
    () => state,
    {
      plan: async (req) => {
        calls++
        return offline(req)
      }
    },
    async () => assert.fail('unnecessary fallback'),
    () => 'test',
    () => now
  )
  await planner.propose(draft, source)
  const plan = structuredClone(draft.plan)
  assert.equal(planner.needsReview(source), false)
  assert.equal(await planner.review(draft, source), false)
  assert.deepEqual(draft.plan, plan)
  assert.equal(calls, 1)
  state.schedule.revision++
  assert.equal(planner.needsReview(source), true)
  assert.equal(calls, 1)
  assert.equal(await planner.review(draft, source), true)
  assert.equal(calls, 2)
  assert.equal(draft.plan.baseRevision, 1)
})

test('a rejected active draft can be discarded without rewriting an oversized payload', async () => {
  const repo = await start()
  let current = record('large')
  const session = new DraftSession(
    () => current,
    (value) => {
      current = value
    },
    () => {}
  )
  await session.save(repo)
  current.text = 'x'.repeat(550000)
  await assert.rejects(session.save(repo), /草稿过大/)
  await session.discard(repo, current.id)
  assert.equal(await repo.getDraft(current.id), undefined)
})

test('manual edits preserve a pending instruction and only its own reply consumes it', async () => {
  const { acceptedPreview, confirmationSummary } = await import(
    '../../frontend/entry/src/main/ets/domain/SavedDrafts.ts'
  )
  const state = emptyState(now)
  const initial = { ...record('draft'), pendingInstruction: '改到明天' }
  const draft = textDraft(state, '交作业', 'preview', 'task')
  const manual = acceptedPreview(state, initial, draft, now, false, false)
  assert.equal(manual.pendingInstruction, initial.pendingInstruction)
  assert.equal(confirmationSummary(state, manual, draft).route, 'untimed')
  const updated = structuredClone(draft)
  const item = updated.operations[0].value
  item.kind = 'FIXED'
  item.pendingTime.localDate = '2026-12-01'
  item.pendingTime.startMinute = 600
  const answer = acceptedPreview(state, manual, updated, now, true, true)
  assert.equal(answer.pendingInstruction, '')
  assert.deepEqual(answer.previous, draft)
  assert.equal(confirmationSummary(state, answer, updated).route, 'point:task')
})
