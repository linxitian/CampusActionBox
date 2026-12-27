import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DB, action, start, now } from './db.mjs'
import { newItem, snapshot } from '../../frontend/entry/src/main/ets/domain/State.ts'
import { MINUTE, iso } from '../../frontend/entry/src/main/ets/domain/Time.ts'
import { initialQuick, quickSave } from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import { editData, saveFields } from '../../frontend/entry/src/main/ets/domain/Editor.ts'
import { offline, repairAfterCommand, validatePlan } from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import { pendingWork } from '../../frontend/entry/src/main/ets/domain/PlanView.ts'
import { isTimePoint, inferTextTiming } from '../../frontend/entry/src/main/ets/domain/Pending.ts'

const { lock, notice } = JSON.parse(
  readFileSync(new URL('../../contracts/fixtures/behavior-cases.json', import.meta.url))
)

for (const sample of lock.cases) {
  test('retained lock / ' + sample.name, () => {
    const request = structuredClone(lock.request)
    request.snapshot.items[0].deadlineAt = sample.itemDue ?? null
    request.snapshot.steps[0].deadlineAt = sample.stepDue ?? null
    const before = structuredClone(request)
    const result = offline(request)
    assert.deepEqual(result.operations, [])
    assert.deepEqual(
      result.unscheduled,
      sample.missing
        ? [{ itemId: 'report', stepId: 'proof', reason: 'LOCK_CONFLICT', remainingMinutes: sample.missing }]
        : []
    )
    validatePlan(request, result)
    assert.deepEqual(request, before)
  })
}

test('changing the deadline blocks a lock without moving it, and undo restores it', async () => {
  const db = new DB()
  const r = await start(db, repairAfterCommand)
  await r.command(action('seed'), ({ schedule }) => {
    const item = newItem('i', '交报告', 'FLEXIBLE', schedule.preferences)
    item.estimatedMinutes = item.remainingMinutes = 60
    item.deadlineAt = iso(now + 180 * MINUTE)
    schedule.items.push(item)
  })
  await r.command(action('place', 1), (s, a) => {
    const form = initialQuick(s, '', now + 60 * MINUTE, now + 120 * MINUTE)
    form.assign = 'i'
    form.lock = true
    quickSave(s, a, form, 0, 'other', 'locked')
  })
  const old = r.state.schedule.blocks[0]
  await r.command(action('earlier', 2, 'EDIT'), (s) => {
    const fields = editData(s, 'i', '', '')
    fields.deadline = '2026-11-30 09:30'
    saveFields(s, fields, '', now)
  })
  const saved = await start(db, repairAfterCommand)
  assert.deepEqual(saved.state.schedule.blocks[0], { ...old, status: 'BLOCKED', revision: 2 })
  assert.equal(pendingWork(saved.state, now)[0].remainingMinutes, 60)
  assert.ok(!saved.state.reminders.some((r) => r.blockId === old.id && r.desired === 'SCHEDULED'))
  const req = { ...lock.request, affectedItemIds: ['i'], baseRevision: 3, snapshot: snapshot(saved.state, now) }
  assert.equal(offline(req).unscheduled[0].reason, 'LOCK_CONFLICT')
  await saved.undo(action('undo', 3, 'UNDO'), 'earlier')
  assert.equal(saved.state.schedule.blocks[0].status, 'ACTIVE')
  assert.deepEqual(pendingWork(saved.state, now), [])
})

test('clearing an optional end turns an appointment into a point and undo restores its interval', async () => {
  const db = new DB()
  const r = await start(db, repairAfterCommand)
  await r.command(action('event'), (s, a) => {
    const form = initialQuick(s, '', now + 120 * MINUTE, now + 180 * MINUTE)
    form.title = '班会'
    quickSave(s, a, form, 0, 'event', 'block')
  })
  await r.command(action('point', 1, 'EDIT'), (s) => {
    const fields = editData(s, 'event', '', '')
    fields.end = ''
    saveFields(s, fields, 'other', now)
  })
  const saved = await start(db, repairAfterCommand)
  assert.ok(isTimePoint(saved.state.schedule.items[0]))
  assert.equal(snapshot(saved.state, now).blocks.length, 0)
  assert.deepEqual(
    saved.state.reminders.filter((r) => r.desired === 'SCHEDULED').map((r) => r.key),
    ['point:event']
  )
  await saved.undo(action('undo', 2, 'UNDO'), 'point')
  assert.equal(saved.state.schedule.blocks[0].status, 'ACTIVE')
  assert.equal(saved.state.schedule.items[0].pendingTime, undefined)
})

test('notice timing is relative to the original date', () => {
  for (const sample of notice.cases) {
    const { hint, deadline } = inferTextTiming(sample.text, Date.parse(notice.published), 'Asia/Shanghai')
    assert.deepEqual([hint.localDate, hint.startMinute, deadline], [sample.day, sample.minute, sample.deadline])
  }
})

test('raw import persists publication and offline planning uses it for points and deadlines', async () => {
  const { resolveReference, planFromSource } = await import(
    '../../frontend/entry/src/main/ets/domain/RawNotice.ts'
  )
  const { textDraft } = await import('../../frontend/entry/src/main/ets/domain/Pending.ts')
  const { confirmDraft } = await import('../../frontend/entry/src/main/ets/domain/Draft.ts')
  const { workingDraft } = await import('../../frontend/entry/src/main/ets/domain/Dialogue.ts')
  const { localInput, parseTime } = await import('../../frontend/entry/src/main/ets/domain/Views.ts')
  const zone = 'Asia/Shanghai'
  const published = Date.parse(notice.published)
  const imported = Date.parse(notice.imported)
  for (const sample of notice.cases) {
    const db = new DB()
    const repo = await start(db, repairAfterCommand)
    const draft = textDraft(repo.state, sample.text, 'draft', 'item')
    const record = {
      id: 'raw',
      text: sample.text,
      images: [],
      referenceAt: null,
      hash: 'test',
      referenceText: localInput(published, zone),
      draft,
      previous: null,
      version: 1,
      status: 'READY',
      createdAt: imported,
      updatedAt: imported
    }
    assert.throws(() => resolveReference({ ...record, referenceText: '11月' }, zone))
    assert.equal(resolveReference({ ...record, referenceText: '', referenceAt: published }, zone), null)
    record.referenceAt = resolveReference(record, zone)
    await repo.saveDraft(record, 0)
    const cmd = { ...action('confirm', 0, 'IMPORT', imported), draftId: 'raw', draftVersion: 1 }
    await repo.command(cmd, (state, a) => confirmDraft(state, a, record))
    const saved = (await start(db, repairAfterCommand)).state
    assert.equal(saved.sources[0].referenceAt, published)
    const plan = workingDraft(saved, saved.schedule.items, 'plan', true, [], 'item', imported)
    const item = plan.operations[0].value
    let prompt
    const offlineRefine = async (_draft, _snapshot, instruction) => {
      prompt = instruction
      throw Error('offline')
    }
    await planFromSource(
      saved,
      { ...record, referenceAt: null },
      plan,
      item,
      imported,
      () => 'id',
      offlineRefine
    )
    assert.ok(prompt.includes('通知发布时间：2026-11-29 15:00'))
    if (sample.deadline) {
      assert.equal(item.deadlineAt, iso(parseTime(sample.day + ' 00:00', zone) + sample.minute * MINUTE))
      assert.equal(item.pendingTime, null)
    } else {
      assert.ok(isTimePoint(item))
      assert.equal(item.pendingTime.localDate, sample.day)
      assert.equal(item.pendingTime.startMinute, sample.minute)
    }
    assert.equal(saved.schedule.items[0].kind, 'FLEXIBLE')
  }
})

test('clearing a draft end only removes its newly proposed interval', async () => {
  const { partialDraft } = await import('../../frontend/entry/src/main/ets/domain/Pending.ts')
  const { overlay, onlyUntimed } = await import('../../frontend/entry/src/main/ets/domain/Draft.ts')
  const r = await start()
  const point = newItem('p', '答辩', 'FIXED', r.state.schedule.preferences)
  point.pendingTime = {
    localDate: '2026-11-30',
    startMinute: 600,
    minutes: null,
    endMinute: null,
    relativeDay: null
  }
  const draft = partialDraft(r.state, [point], 'new')
  draft.operations[0].expectedRevision = null
  for (const end of ['11:00', '']) {
    const fields = editData(r.state, 'p', '', '', draft)
    fields.end = end
    saveFields(r.state, fields, 'preview', now, draft)
  }
  assert.ok(onlyUntimed(draft))
  assert.ok(isTimePoint(overlay(r.state, draft, now).schedule.items[0]))
  assert.equal(draft.operations.length, 1)
})

test('interval to point to new interval never resurrects the old time on restore', async () => {
  const { cancel, restoreCancelled, finish, reopen } = await import(
    '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
  )
  const { pack, unpack } = await import('../../frontend/entry/src/main/ets/domain/Backup.ts')
  const db = new DB()
  const repo = await start(db, repairAfterCommand)
  await repo.command(action('new'), (s, a) => {
    const form = initialQuick(s, '', now + 120 * MINUTE, now + 180 * MINUTE)
    form.title = '答辩'
    quickSave(s, a, form, 0, 'i', 'old')
  })
  for (const [id, end] of [
    ['clear', ''],
    ['change', '12:00']
  ]) {
    await repo.command(action(id, repo.state.schedule.revision, 'EDIT'), (state) => {
      const fields = editData(state, 'i', '', '')
      fields.start = '2026-11-30 11:00'
      fields.end = end
      saveFields(state, fields, 'new', now)
    })
  }
  await repo.command(action('cancel', 3, 'CANCEL'), (s) => cancel(s, 'i', now))
  const revived = await start(db, repairAfterCommand)
  await revived.command(action('restore', 4, 'RESTORE'), (s) => restoreCancelled(s, 'i'))
  assert.deepEqual(
    snapshot(revived.state, now).blocks.map((b) => b.id),
    ['new']
  )
  await revived.command(action('finish', 5, 'FINISH'), (s, cmd) => finish(s, cmd, 'i', null))
  const restored = unpack(pack(revived.state, now), now, 'Asia/Shanghai')
  reopen(restored, action('reopen', 6, 'REOPEN'), 'i', null)
  assert.deepEqual(
    snapshot(restored, now).blocks.map((b) => b.id),
    ['new']
  )
})

test('extending a deadline in a draft credits the lock once and still respects other collisions', async () => {
  const { workingDraft } = await import('../../frontend/entry/src/main/ets/domain/Dialogue.ts')
  const { previewRequest, confirmDraft } = await import('../../frontend/entry/src/main/ets/domain/Draft.ts')
  const { newBlock } = await import('../../frontend/entry/src/main/ets/domain/State.ts')
  const { executionMinutes } = await import('../../frontend/entry/src/main/ets/domain/Availability.ts')
  for (const conflict of [false, true]) {
    const db = new DB()
    const repo = await start(db, repairAfterCommand)
    await repo.command(action('new'), ({ schedule }) => {
      const item = newItem('i', '报告', 'FLEXIBLE', schedule.preferences)
      item.estimatedMinutes = item.remainingMinutes = 60
      item.deadlineAt = iso(now + 90 * MINUTE)
      schedule.items.push(item)
      schedule.blocks.push({
        ...newBlock('lock', item, now + 60 * MINUTE, now + 120 * MINUTE),
        mobility: 'LOCKED'
      })
      if (conflict) {
        const event = newItem('meeting', '开会', 'FIXED', schedule.preferences)
        schedule.items.push(event)
        schedule.blocks.push(newBlock('fixed', event, now + 60 * MINUTE, now + 90 * MINUTE))
      }
    })
    const draft = workingDraft(repo.state, [repo.state.schedule.items[0]], 'preview', true, [], 'i', now)
    draft.operations[0].value.deadlineAt = iso(now + 240 * MINUTE)
    const request = previewRequest(repo.state, draft, now, 'solve')
    draft.plan = offline(request)
    assert.equal(repo.state.schedule.blocks[0].status, 'BLOCKED')
    assert.equal(request.snapshot.blocks[0].status, conflict ? 'BLOCKED' : 'ACTIVE')
    assert.equal(draft.plan.operations.length, conflict ? 1 : 0)
    const record = {
      id: 'r',
      version: 1,
      hash: '',
      text: '',
      images: [],
      referenceAt: null,
      previous: null,
      status: 'READY',
      createdAt: now,
      updatedAt: now,
      manualPlan: true,
      draft
    }
    await repo.saveDraft(record, 0)
    const cmd = { ...action('confirm', 1, 'MANUAL_PLAN'), draftId: 'r', draftVersion: 1, plan: draft.plan }
    await repo.command(cmd, (s, a) => confirmDraft(s, a, record))
    const saved = await start(db, repairAfterCommand)
    assert.equal(executionMinutes(saved.state.schedule, 'i', now), 60)
    assert.equal(saved.state.schedule.blocks[0].status, conflict ? 'BLOCKED' : 'ACTIVE')
  }
})
