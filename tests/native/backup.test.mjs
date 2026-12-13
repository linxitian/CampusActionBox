import test from 'node:test'
import assert from 'node:assert/strict'
import { DB, action, now, start } from './db.mjs'
import { pack, unpack, defaults, originalPaths } from '../../frontend/entry/src/main/ets/domain/Backup.ts'
import { matches } from '../../frontend/entry/src/main/ets/domain/Shapes.ts'
import { retire } from '../../frontend/entry/src/main/ets/domain/Reconcile.ts'
import { repairAfterCommand } from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import { newItem, newBlock, snapshot } from '../../frontend/entry/src/main/ets/domain/State.ts'
import { activeEvent, finish, reopen, setActual, eraseHistory, cancel } from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import { MINUTE, ms } from '../../frontend/entry/src/main/ets/domain/Time.ts'
import { totals } from '../../frontend/entry/src/main/ets/domain/Views.ts'

const nothing=async()=>{}
async function populated() {
  const db=new DB()
  const r=await start(db,repairAfterCommand)
  await r.command(action('add'),s=>{
    const i=newItem('fixed','合成会议','FIXED',s.schedule.preferences)
    const task=newItem('project','合成报告','FLEXIBLE',s.schedule.preferences)
    task.estimatedMinutes=task.remainingMinutes=55
    s.schedule.items.push(i,task)
    s.schedule.blocks.push(newBlock('slot',i,now-20*MINUTE,now+40*MINUTE))
    s.sources.push({id:'source',text:'PRIVATE TEXT',hash:'TEST-HASH',images:['file://SENSITIVE'],kind:'MIXED',time:now,referenceAt:null})
    s.sourceIds.fixed='source'
    s.options.avatar='file://PRIVATE AVATAR'
    s.options.readIds=['LOCAL MESSAGE']
    s.options.keepImages=true
    s.options.nickname='测试'
  })
  await r.command(action('complete',1,'FINISH'),(s,a)=>finish(s,a,'fixed',null))
  return {db,r}
}

test('redacted portable backup round trip preserves former appointment end and revisions',async()=>{
  const {db,r}=await populated()
  assert.equal((await db.rows('PRAGMA user_version'))[0].user_version,3)
  const raw=pack(r.state,now)
  assert.doesNotMatch(raw,/PRIVATE|SENSITIVE|TEST-HASH|LOCAL MESSAGE|keepImages|systemId|sourceIds/)
  const loaded=unpack(raw,now)
  assert.equal(loaded.options.avatar,'')
  assert.equal(loaded.options.keepImages,false)
  assert.equal(loaded.options.nickname,'测试')
  const draft={id:'temp',version:1,status:'PENDING',draft:null,text:'PRIVATE',createdAt:now,updatedAt:now}
  await r.saveDraft(draft,0)
  await r.replace(raw,2,now,nothing)
  assert.equal(r.state.schedule.revision,3)
  assert.equal((await r.drafts()).length,0)
  assert.equal((await r.changes()).length,0)
  assert.equal((await r.claim('REPLAN',now)).length,1)
  const reboot=await start(db)
  assert.equal(totals(reboot.state,now).all,1)
  assert.equal(ms(reboot.state.schedule.blocks[0].endAt),now)
  await reboot.command(action('open',3,'REOPEN'),(s,a)=>reopen(s,a,'fixed',null))
  assert.equal(ms(reboot.state.schedule.blocks[0].endAt),now+40*MINUTE)
  assert.equal(totals(reboot.state,now).all,0)
  assert.deepEqual(await db.rows('PRAGMA foreign_key_check'),[])
  await reboot.replace(null,4,now,nothing)
  const empty=await start(db)
  assert.equal(empty.state.schedule.revision,5)
  assert.equal(empty.state.schedule.items.length,0)
  assert.equal(empty.state.sources.length,0)
  assert.equal(empty.state.completions.length,0)
  assert.equal(empty.state.lastPlan,null)
})

test('invalid schema, dates, relationships, duplicate or untrusted fields leave SQL and system reminders untouched',async()=>{
  const {db,r}=await populated()
  const raw=pack(r.state,now)
  assert.ok(matches(JSON.parse(raw),'BackupV1'))
  let touched=false
  const retire=async()=>{touched=true}
  for(const corrupt of [
    d=>d.version=2,
    d=>d.settings.avatar='file://unsafe',
    d=>d.settings.theme='BLACK',
    d=>d.settings.fixedLead=-5,
    d=>d.settings.disabledRules=null,
    d=>d.settings.termId='missing',
    d=>d.settings.weekStart=6,
    d=>d.schedule.preferences.rules[0].weekday=false,
    d=>d.schedule.preferences.rules[1].reason={},
    d=>d.schedule.blocks[0].startAt='2026-02-31T10:00:00Z',
    d=>d.schedule.blocks[0].startAt='2026-06-11T10:00:00',
    d=>d.schedule.blocks[0].itemId='unknown',
    d=>d.schedule.items[0].id='__proto__',
    d=>d.schedule.items[1].status='COMPLETED',
    d=>d.schedule.items[1].deadlineAt='not-a-date',
    d=>d.schedule.items[1].sql='irrelevant',
    d=>d.completions.push(d.completions[0]),
    d=>d.completions[0].stepId='missing',
    d=>d.completions[0].completedAt=now+60000,
    d=>d.deleted.push({id:'project',deletedAt:now}),
    d=>d.completions=[]
  ]) {
    const v=JSON.parse(raw)
    corrupt(v)
    await assert.rejects(r.replace(JSON.stringify(v),2,now,retire))
  }
  await assert.rejects(r.replace(raw,1,now,retire),/变化/)
  await assert.rejects(r.replace('x',2,now,retire),/解析/)
  assert.equal(touched,false)
  assert.equal((await start(db)).state.schedule.items.length,2)
  assert.equal(r.state.schedule.revision,2)
})

test('destructive import never cascades away a live handle and rolls back mid-write errors',async()=>{
  const {db,r}=await populated()
  const raw=pack(r.state,now)
  const fake={active:async()=>[{handle:123,tag:9}],remove:async()=>{}}
  await assert.rejects(r.replace(null,2,now,()=>retire(fake)),/旧系统提醒/)
  assert.equal((await r.changes()).length,2)
  db.fail='INSERT INTO completion_events'
  await assert.rejects(r.replace(raw,2,now,nothing),/fault/)
  assert.equal(r.state.schedule.revision,2)
  const found=await start(db)
  assert.equal(found.state.completions.length,1)
  assert.equal(found.state.sources[0].text,'PRIVATE TEXT')
  assert.equal((await found.changes()).length,2)
  assert.deepEqual(await db.rows('PRAGMA foreign_key_check'),[])
})

test('recorded minutes are explicit, archiving preserves stats, erasing history invalidates only the selected parent',async()=>{
  const {db,r}=await populated()
  await r.command(action('other',2,'FINISH'),(s,a)=>finish(s,a,'project',null))
  await r.command(action('time',3,'ACTUAL'),s=>{
    setActual(s,activeEvent(s,'fixed',null).id,60)
    setActual(s,activeEvent(s,'project',null).id,43)
  })
  assert.equal(snapshot(r.state,now).dailyUsage[0].minutes,43)
  await r.command(action('archive',4,'CANCEL'),s=>cancel(s,'project',now))
  assert.equal(totals(r.state,now).all,2)
  await r.command(action('forget',5,'REMOVE_HISTORY'),s=>eraseHistory(s,'project',now))
  assert.equal(totals(r.state,now).all,1)
  assert.deepEqual(snapshot(r.state,now).dailyUsage,[])
  const after=await start(db)
  assert.equal(after.state.completions.length,1)
  assert.equal(after.state.completions[0].actualMinutes,60)
  assert.ok(unpack(pack(after.state,now),now))
  assert.throws(()=>eraseHistory(after.state,'project',now))
  assert.deepEqual([...originalPaths(after.state,[{images:['a'],lastInput:{images:['b']}}])],['file://SENSITIVE','a','b'])
  defaults(after.state)
  assert.equal(after.state.options.nickname,'测试')
  assert.equal(after.state.options.keepImages,false)
})

test('on-device calibration needs five comparable measured events, skips user estimates and does not apply twice',async()=>{
  const {calibrate,historyRatios}=await import('../../frontend/entry/src/main/ets/domain/Calibration.ts')
  const {emptyState}=await import('../../frontend/entry/src/main/ets/domain/State.ts')
  const s=emptyState(now)
  const add=(n,title,value)=>{
    const i=newItem('past'+n,title,'PROJECT',s.schedule.preferences)
    i.estimatedMinutes=i.remainingMinutes=60
    s.schedule.items.push(i)
    finish(s,action('done'+n,0,'FINISH',now-n*MINUTE),i.id,null,false,value)
  }
  for(let j=1;j<5;j++)add(j,'实验报告'+j,120)
  add(10,'读书计划',120)
  add(11,'实验报告11',null)
  const i=newItem('new','实验报告17','PROJECT',s.schedule.preferences)
  i.estimatedMinutes=i.remainingMinutes=60
  const steps=[30,20,10].map((n,j)=>({id:'s'+j,itemId:'new',title:'步骤'+j,estimatedMinutes:n,remainingMinutes:n}))
  const d={operations:[{op:'UPSERT_ITEM',value:i},...steps.map(x=>({op:'UPSERT_STEP',value:x}))],plan:{},autoEstimateItemIds:['new']}
  assert.equal(historyRatios(s,i).length,4)
  assert.equal(calibrate(s,d),false)
  assert.equal(i.estimatedMinutes,60)
  add(5,'实验报告5',120)
  assert.equal(calibrate(s,d),false)
  d.autoEstimateItemIds=[i.id]
  assert.equal(calibrate(s,d),true)
  assert.equal(i.estimatedMinutes,101)
  assert.equal(steps.reduce((a,b)=>a+b.estimatedMinutes,0),101)
  assert.equal(d.plan,null)
  assert.equal(calibrate(s,d),false)
  assert.equal(i.estimatedMinutes,101)
  assert.match(d.notices[0],/5 次同类记录/)
})
