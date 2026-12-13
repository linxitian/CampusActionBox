import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DB, now, action, start } from './db.mjs'
import { courses, at, calendar, iso, MINUTE, DAY } from '../../frontend/entry/src/main/ets/domain/Time.ts'
import { finish, reopen, cancel, expire } from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import { newItem,newBlock,policy } from '../../frontend/entry/src/main/ets/domain/State.ts'

function create(state) {
  const s=state.schedule
  const i=newItem('a','合成报告','FLEXIBLE',s.preferences)
  i.estimatedMinutes=i.remainingMinutes=120
  s.items.push(i)
  s.blocks.push(newBlock('b',i,now+60*MINUTE,now+180*MINUTE))
}
function fixed(s,a=now+90*MINUTE,z=now+120*MINUTE) {
  const i=newItem('f','合成会议','FIXED',s.preferences)
  s.items.push(i)
  s.blocks.push(newBlock('fixed',i,a,z))
}
test('whole command rolls back on fault including change log and publication',async()=>{
  const db=new DB(), repo=await start(db)
  db.fail='INSERT INTO outbox_events'
  await assert.rejects(repo.command(action('a'),create),/fault/)
  assert.equal(repo.state.schedule.revision,0)
  for (const name of ['items','schedule_blocks','change_logs','reminders','outbox_events']) {
    assert.equal((await db.rows('SELECT * FROM '+name)).length,0)
  }
  db.fail=null
  assert.equal(await repo.command(action('a'),create),true)
  assert.equal(await repo.command(action('a'),create),false)
  await assert.rejects(repo.command(action('stale'),create),/更新/)
  const reloaded=await start(db)
  assert.deepEqual(reloaded.state,repo.state)
})
test('A03 A06 A07 A09 duplicate, release, durable history, undo preserves later appointment',async()=>{
  const db=new DB(),repo=await start(db)
  await repo.command(action('create'),create)
  const done=action('click',1,'FINISH',now+120*MINUTE)
  const click=(s,a)=>finish(s,a,'a',null)
  assert.deepEqual(await Promise.all([repo.command(done,click),repo.command(done,click)]),[true,false])
  assert.equal(await repo.command(action('again',2),click),false)
  assert.equal(repo.state.schedule.blocks[0].endAt,iso(done.at))
  assert.equal(repo.state.reminders[0].desired,'CANCELLED')
  const after=await start(db)
  assert.equal(after.state.completions.length,1)
  assert.equal(after.state.schedule.items[0].status,'COMPLETED')
  await after.command(action('new',2,'ADD',done.at),s=>fixed(s.schedule,done.at,done.at+60*MINUTE))
  await after.undo(action('undo',3,'UNDO',done.at),'click')
  assert.equal(after.state.completions[0].revokedAt,done.at)
  assert.equal(after.state.schedule.items[0].status,'PENDING')
  assert.equal(calendar(after.state.schedule,done.at,done.at+60*MINUTE).length,1)
  await assert.rejects(after.undo(action('undo2',4,'UNDO',done.at),'click'),/撤销/)
  const jobs=await after.claim('REPLAN',done.at)
  assert.ok(jobs.length>0)
  assert.equal((await after.claim('REPLAN',done.at+1000)).length,0)
  const reboot=await start(db)
  const recovered=await reboot.claim('REPLAN',done.at+121000)
  assert.deepEqual(recovered.map(j=>j.id),jobs.map(j=>j.id))
  await after.settle(jobs,'',done.at+121000) // old consumer no longer holds the lease
  assert.equal((await db.rows("SELECT * FROM outbox_events WHERE status='PROCESSING'")).length,recovered.length)
  await reboot.settle(recovered,'OFFLINE',done.at+121000)
  assert.equal((await reboot.claim('REPLAN',done.at+121001)).length,0)
  const again=await reboot.claim('REPLAN',done.at+130000)
  assert.equal(again[0].retry,1)
  await reboot.settle(again,'',done.at+130001)
  assert.equal(reboot.state.schedule.revision,4)
})
test('A02 A04 immutable changes invalidate movable and mark locked without unlocking', async()=>{
  for(const locked of [true,false]) {
    const repo=await start()
    await repo.command(action('a'),s=>{create(s);if(locked)s.schedule.blocks[0].mobility='LOCKED'})
    await repo.command(action('f',1),s=>fixed(s.schedule))
    assert.deepEqual(repo.state.schedule.blocks.map(b=>b.status),[locked?'BLOCKED':'INVALIDATED','ACTIVE'])
    await repo.command(action('c',2),s=>cancel(s,'f',now))
    if (locked) assert.equal(repo.state.schedule.blocks[0].status,'ACTIVE')
  }
})
test('dependency completion, automatic parent, reopen only the original step',async()=>{
  const db=new DB(), repo=await start(db)
  await repo.command(action('a'),state=>{
    const s=state.schedule
    s.items.push(newItem('p','合成目标','PROJECT',s.preferences))
    for(const id of ['x','y']) s.steps.push({id,itemId:'p',title:id,description:'',status:'PENDING',
      estimatedMinutes:20,remainingMinutes:20,deadlineAt:null,sessionPolicy:policy(s.preferences),revision:1})
    s.dependencies.push({predecessorId:'x',successorId:'y'})
  })
  const step=id=>(s,a)=>finish(s,a,'p',id)
  await assert.rejects(repo.command(action('bad',1),step('y')),/前置/)
  await assert.rejects(repo.command(action('parent',1),(s,a)=>finish(s,a,'p',null)),/确认/)
  await repo.command(action('x',1,'STEP_FINISH'),step('x'))
  assert.equal(repo.state.schedule.items[0].status,'IN_PROGRESS')
  await repo.command(action('y',2,'STEP_FINISH'),step('y'))
  const restarted=await start(db)
  assert.equal(restarted.state.completions.filter(e=>!e.stepId).length,1)
  assert.equal(restarted.state.completions.filter(e=>e.stepId).length,2)
  await restarted.undo(action('z',3,'UNDO'),'x')
  assert.equal(restarted.state.schedule.steps[1].status,'COMPLETED')
  assert.equal(restarted.state.schedule.items[0].status,'IN_PROGRESS')
  assert.ok(restarted.state.messages[0].includes('保留'))
})
test('A12 moved from outside, cancelled, occurrence identity and term validity',async()=>{
  const repo=await start()
  await repo.command(action('add'),state=>{
    const s=state.schedule
    s.items.push(newItem('c','合成课程','COURSE',s.preferences))
    s.semesters.push({id:'term',name:'合成学期',week1Monday:'2026-11-16',weekCount:16,timezone:'Asia/Shanghai',
      periods:[{periodNo:1,startMinute:480,endMinute:525}]})
    s.courseRules.push({id:'r',itemId:'c',semesterId:'term',weekday:1,startPeriod:1,endPeriod:1,
      weeks:[1,3,5],teacher:null,location:null,revision:1})
    s.courseExceptions.push({id:'e',ruleId:'r',originalLocalDate:'2026-11-16',action:'MOVE',
      startAt:iso(now+DAY),endAt:iso(now+DAY+45*MINUTE),location:'A1',revision:1},
      {id:'n',ruleId:'r',originalLocalDate:'2026-11-30',action:'CANCEL',startAt:null,endAt:null,location:null,revision:1})
  })
  const events=courses(repo.state.schedule,now,now+7*DAY)
  assert.equal(events.length,1)
  assert.equal(events[0].id,'r:2026-11-16')
  assert.equal(events[0].place,'A1')
  assert.equal(repo.state.schedule.blocks.length,0)
  await assert.rejects(repo.command(action('done',1),(s,a)=>finish(s,a,'c',null)),/课程/)
  await assert.rejects(repo.command(action('bad',1),s=>{s.schedule.courseRules[0].weeks=[17]}),/教学周/)
  for (const day of ['2026-03-08','2026-11-01']) {
    assert.throws(()=>at(day,day.includes('03-08')?150:90,'America/New_York'),/时区/)
  }
})
test('A01 isolated draft, compare-and-set and no changes on cancellation',async()=>{
  const db=new DB(),repo=await start(db)
  const d={id:'draft',text:'合成',images:[],referenceAt:null,hash:'',draft:null,previous:null,version:1,
    status:'PENDING',createdAt:now,updatedAt:now}
  await repo.saveDraft(d,0)
  const restart=await start(db)
  assert.deepEqual(await restart.drafts(),[d])
  await assert.rejects(restart.saveDraft(d,0),/更新/)
  await restart.saveDraft({...d,version:2,status:'CANCELLED'},1)
  assert.deepEqual(await restart.drafts(),[])
  assert.equal(restart.state.schedule.revision,0)
  assert.deepEqual(await restart.changes(),[])
})
test('fixed default lead, never backfill, expiry does not mark complete',async()=>{
  const repo=await start()
  await repo.command(action('x'),s=>fixed(s.schedule))
  assert.equal(repo.state.reminders[0].at,now+30*MINUTE)
  await repo.command(action('y',1,'FINISH'),(s,a)=>finish(s,a,'f',null))
  await repo.undo(action('z',2,'UNDO',now+50*MINUTE),'y')
  assert.equal(repo.state.schedule.blocks[0].status,'ACTIVE')
  assert.equal(repo.state.reminders[0].desired,'CANCELLED')
  await repo.command(action('add',3),create)
  await repo.command(action('expire',4,'EXPIRE',now+DAY),(s,a)=>expire(s,a.at))
  assert.ok(repo.state.schedule.items.every(x=>x.status==='PENDING'))
})
