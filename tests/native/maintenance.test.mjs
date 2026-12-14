import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,action,now} from './db.mjs'
import {Maintenance} from '../../frontend/entry/src/main/ets/domain/Maintenance.ts'
import {synchronize,applyAcknowledgements} from '../../frontend/entry/src/main/ets/domain/Reconcile.ts'
import {initialQuick,quickSave,moveSlot,deleteSlot} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {newItem,newBlock,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {finish} from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import {ms,MINUTE,iso,occupied} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'

let counter=0
function uid() { return String(++counter) }
function worker(db,online,clock=()=>now) {
  return new Maintenance(db,online,async req=>offline(req),async()=>{},uid,()=>{},clock)
}
const h=60*MINUTE
function seed(state){
  const s=state.schedule
  s.preferences.breakMinutes=0
  const i=newItem('x','合成实验','FLEXIBLE',s.preferences)
  i.estimatedMinutes=i.remainingMinutes=60
  s.items.push(i)
}
function add(repo,id,a,z) {
  const form=initialQuick(repo.state,'',a,z)
  form.title='合成安排'+id
  return repo.command(action(id,repo.state.schedule.revision),(s,c)=>quickSave(s,c,form,a,id,'f'+id))
}

test('offline first, recovery retains legal incumbent, immutable overlap, move and undo',async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  const offlineWorker=worker(repo,async()=>{throw Error('offline')})
  await repo.command(action('create'),seed)
  await offlineWorker.drain()
  const first=repo.state.schedule.blocks[0]
  assert.equal(first.startAt,iso(now+h))
  assert.equal(repo.state.lastPlan.solverStatus,'FALLBACK')
  assert.equal((await db.rows("SELECT * FROM outbox_events WHERE status='PENDING'")).length,1)
  const active=()=>repo.state.schedule.blocks.filter(occupied)
  await add(repo,'f',now+h,now+2*h)
  assert.equal(active().length,1)
  await add(repo,'f2',now+1.5*h,now+2.5*h)
  const online=worker(repo,async req=>offline(req),()=>now+15000)
  await online.drain()
  assert.equal(active().length,3)
  const b=active().find(b=>b.itemId==='x')
  assert.equal(b.startAt,iso(now+2.5*h))
  assert.equal(repo.state.schedule.blocks.filter(x=>x.itemId==='x' && occupied(x)).length,1)
  const base=repo.state.schedule.revision
  await assert.rejects(repo.command(action('bad',base),(s,c)=>moveSlot(s,c,b.id,ms(b.startAt),now+h,now+2*h,'z')))
  await repo.command(action('good',base),(s,c)=>moveSlot(s,c,b.id,ms(b.startAt),now+6*h,now+7*h,'z'))
  assert.equal(active().find(x=>x.itemId==='x').mobility,'MOVABLE')
  await repo.undo(action('restore',base+1,'UNDO'),'good')
  assert.equal(active().find(x=>x.itemId==='x').startAt,b.startAt)
  await online.drain()
  const rev=repo.state.schedule.revision
  await online.drain()
  assert.equal(repo.state.schedule.revision,rev)
})

test('A06 single flight, stale result rejected on overlapping edit, no replan loop',async()=>{
  const repo=await start(new DB(),repairAfterCommand)
  await repo.command(action('create'),seed)
  let calls=0, peak=0, running=0
  const w=worker(repo,async req=>{
    running++
    peak=Math.max(peak,running)
    if (++calls===1) {
      await add(repo,'f',now+h,now+3*h)
      w.drain()
    }
    running--
    return offline(req)
  })
  await Promise.all([w.drain(),w.drain()])
  assert.equal(peak,1)
  assert.equal(calls,2)
  const b=repo.state.schedule.blocks.find(b=>b.itemId==='x')
  assert.equal(b.startAt,iso(now+3*h))
  assert.equal((await repo.changes()).filter(c=>c.type==='REPLAN').length,1)
})

test('assignment reuses a real task and removal retains work for replanning',async()=>{
  const repo=await start(new DB(),repairAfterCommand)
  await repo.command(action('create'),seed)
  const f=initialQuick(repo.state,'',now+h,now+2*h)
  f.assign='x'
  await repo.command(action('assign',1),(s,c)=>quickSave(s,c,f,0,'unused','block'))
  assert.equal(repo.state.schedule.items.length,1)
  await repo.command(action('remove',2),(s,c)=>deleteSlot(s,c,'block',now+h,false,''))
  assert.equal(repo.state.schedule.items[0].remainingMinutes,60)
  assert.equal(repo.state.schedule.blocks[0].status,'CANCELLED')
})

test('reminder: repeat reconciliation, lost acknowledgment, reschedule, revoke and denied permission',async()=>{
  const repo=await start()
  await add(repo,'f',now+2*h,now+3*h)
  let granted=true
  let active=[]
  let added=0
  const provider={enabled:async()=>granted,active:async()=>active.slice(),add:async(r,tag)=>{
    active.push({handle:++added,tag})
    return added
  },remove:async handle=>{active=active.filter(a=>a.handle!==handle)}}
  const sync=async()=>{
    const changes=await synchronize(repo.state.reminders,provider,now)
    await repo.refreshReminders(now,rows=>applyAcknowledgements(rows,changes))
  }
  const old=await synchronize(repo.state.reminders,provider,now)
  await sync()
  assert.equal(added,1)
  assert.equal(repo.state.schedule.revision,1)
  await repo.command(action('move',1),(s,c)=>moveSlot(s,c,'ff',now+2*h,now+3*h,now+4*h,'id'))
  await repo.refreshReminders(now,rows=>applyAcknowledgements(rows,old))
  assert.equal(repo.state.reminders[0].actual,'PENDING')
  await sync()
  assert.deepEqual(active.map(v=>v.handle),[2])
  granted=false
  await sync()
  assert.equal(active.length,0)
  assert.equal(repo.state.reminders[0].desired,'SCHEDULED')
  granted=true
  await sync()
  await repo.command(action('done',2,'FINISH'),(s,c)=>finish(s,c,'f',null))
  await sync()
  assert.equal(active.length,0)
  assert.equal(repo.state.reminders[0].actual,'CANCELLED')
})

test('manual locks cannot bypass hard limits, a later fixed overlap keeps a blocked lock',async()=>{
  const r=await start(new DB(),repairAfterCommand)
  await r.command(action('task'),s=>{
    seed(s)
    s.schedule.items[0].deadlineAt=iso(now+7*h)
  })
  const place=(id,a,z)=>{
    const f=initialQuick(r.state,'',a,z)
    f.assign='x'
    f.lock=true
    return r.command(action(id,r.state.schedule.revision),(s,c)=>quickSave(s,c,f,a,'unused',id))
  }
  await assert.rejects(place('protected',now+4*h,now+4.5*h),/休息/)
  await assert.rejects(place('after',now+7*h,now+8*h),/截止/)
  await assert.rejects(place('over',now+1*h,now+2.5*h),/剩余/)
  await assert.rejects(place('short',now+h,now+h+10*MINUTE),/单次/)
  assert.equal(r.state.schedule.revision,1)
  await place('legal',now+1*h,now+2*h)
  await add(r,'meeting',now+1.5*h,now+3*h)
  const locked=r.state.schedule.blocks.find(x=>x.id==='legal')
  assert.equal(locked.mobility,'LOCKED')
  assert.equal(locked.status,'BLOCKED')
  assert.equal(locked.startAt,iso(now+h))
  await r.undo(action('restore',3,'UNDO'),'meeting')
  assert.equal(r.state.schedule.blocks.find(x=>x.id==='legal').status,'ACTIVE')
})

test('placement checks remaining daily capacity and predecessor completion even on distant dates',async()=>{
  const r=await start(new DB(),repairAfterCommand)
  await r.command(action('tasks'),s=>{
    seed(s)
    const item=s.schedule.items[0]
    s.schedule.preferences.maxDailyTaskMinutes=45
    s.schedule.steps=['A','B'].map(id=>({id,title:id,description:'',itemId:item.id,
      estimatedMinutes:30,remainingMinutes:30,deadlineAt:null,status:'PENDING',sessionPolicy:item.sessionPolicy,revision:1}))
    s.schedule.dependencies.push({predecessorId:'A',successorId:'B'})
  })
  const place=(step,a)=>{
    const f=initialQuick(r.state,'',a,a+30*MINUTE)
    f.assign='x'
    f.step=step
    f.lock=true
    return r.command(action('put'+step,r.state.schedule.revision),(s,c)=>quickSave(s,c,f,a,'unused',step))
  }
  const placementAt=now+24*40*h+h
  await assert.rejects(place('B',placementAt),/前置/)
  await place('A',placementAt)
  await assert.rejects(place('B',placementAt+h),/上限/)
  await place('B',placementAt+24*h)
  assert.equal(r.state.schedule.blocks.length,2)
})

test('partial horizon expands to place a task released on day 12 and leaves a hard day-5 deadline untouched',async()=>{
  const r=await start(new DB(),repairAfterCommand)
  await r.command(action('future'),s=>{
    seed(s)
    s.schedule.items[0].earliestStartAt=iso(now+12*24*h)
    s.schedule.items[0].deadlineAt=iso(now+13*24*h)
    const other=newItem('other','无法按时完成','FLEXIBLE',s.schedule.preferences)
    other.estimatedMinutes=other.remainingMinutes=60
    other.earliestStartAt=iso(now+6*24*h)
    other.deadlineAt=iso(now+5*24*h)
    s.schedule.items.push(other)
  })
  const requests=[]
  await worker(r,async req=>{requests.push(req);return offline(req)}).drain()
  assert.equal(requests.length,2)
  assert.equal(ms(requests[0].snapshot.horizonEnd),now+7*24*h)
  assert.equal(ms(requests[1].snapshot.horizonEnd),now+30*24*h)
  assert.equal(r.state.lastPlan.horizonDays,30)
  assert.equal(r.state.schedule.blocks.length,1)
  assert.equal(ms(r.state.schedule.blocks[0].startAt),now+12*24*h+h)
  assert.equal(r.state.lastPlan.unscheduled[0].itemId,'other')
  assert.equal(r.state.lastPlan.unscheduled[0].remainingMinutes,60)
})
test('optional broader plans cannot sacrifice another task or run on an obsolete revision',async()=>{
  const {improve,betterCoverage}=await import('../../frontend/entry/src/main/ets/domain/Horizon.ts')
  const row=(id,n)=>({itemId:id,stepId:null,remainingMinutes:n,reason:'NO_WINDOW'})
  assert.equal(betterCoverage({unscheduled:[row('a',40)]},{unscheduled:[row('b',5)]}),false)
  assert.equal(betterCoverage({unscheduled:[row('a',40)]},{unscheduled:[row('a',39)]}),true)
  assert.equal(betterCoverage({unscheduled:[row('a',40)]},{unscheduled:[row('a',40)]}),false)
  const stale={request:{snapshot:{}},result:{unscheduled:[row('a',40)]}}
  const fail=async()=>{assert.fail('obsolete snapshot must not launch more work')}
  assert.equal(await improve(stale,fail,fail,uid,()=>false),stale)
})

test('two consecutively missed plans stop auto-refill across restart until workload confirmation',async()=>{
  const db=new DB()
  const r=await start(db,repairAfterCommand)
  let clock=now
  const w=worker(r,async req=>offline(req),()=>clock)
  await r.command(action('create'),seed)
  await w.drain()
  const current=()=>r.state.schedule.blocks.find(b=>occupied(b))
  assert.ok(current())
  clock=ms(current().endAt)+MINUTE
  await w.drain(true)
  assert.equal(r.state.missed.x,1)
  assert.ok(current())
  clock=ms(current().endAt)+MINUTE
  await w.drain(true)
  assert.equal(r.state.missed.x,2)
  assert.equal(current(),undefined)
  const restored=await start(db,repairAfterCommand)
  assert.equal(restored.state.missed.x,2)
  const {inbox}=await import('../../frontend/entry/src/main/ets/domain/Inbox.ts')
  const checks=inbox(restored.state,[],await restored.changes(),clock).filter(n=>n.id.startsWith('review:'))
  assert.equal(checks.length,1)
  assert.equal(checks[0].target,'x')
  assert.equal(checks[0].title,'合成实验')
  assert.equal(restored.state.completions.length,0)
  assert.equal(restored.state.schedule.items[0].remainingMinutes,60)
  const active=worker(restored,async req=>offline(req),()=>clock)
  const base=restored.state.schedule.revision
  await restored.command({...action('confirmMinutes',base,'ACK_PROGRESS',clock),target:'x'},()=>{})
  await active.drain()
  assert.equal(restored.state.missed.x,undefined)
  assert.equal(restored.state.schedule.blocks.filter(occupied).length,1)
})

test('an applied local plan survives repeated disconnects and is checked once on reconnection without churn',async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  await repo.command(action('initial'),seed)
  let clock=now,attempts=0
  const down=worker(repo,async()=>{attempts++;throw Error('offline')},()=>clock)
  for(let j=0;j<9;j++){
    await down.drain()
    clock+=61000
  }
  assert.equal(attempts,9)
  assert.equal(repo.state.schedule.revision,2)
  const work=(await db.rows("SELECT * FROM outbox_events WHERE event_type='REPLAN'"))[0]
  assert.equal(work.status,'PENDING')
  assert.equal(work.retry_count,0)
  assert.equal(work.last_error_code,'LOCAL_APPLIED')
  const original=copy(repo.state.schedule.blocks)
  const restored=await start(db,repairAfterCommand)
  let calls=0
  const up=worker(restored,async req=>{
    calls++
    const r=offline(req)
    r.operations=[{op:'MOVE_BLOCK',blockId:original[0].id,expectedRevision:original[0].revision,
      startAt:iso(now+2*h),endAt:iso(now+3*h)}]
    return r
  },()=>clock)
  await up.drain(true)
  await up.drain()
  assert.equal(calls,1)
  assert.deepEqual(restored.state.schedule.blocks,original)
  assert.equal((await db.rows("SELECT * FROM outbox_events WHERE event_type='REPLAN'"))[0].status,'DONE')
})

test('network recovery fills genuinely missing minutes; real failures remain bounded',async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  await repo.command(action('create'),seed)
  const [job]=await repo.claim('REPLAN',now)
  await repo.settle([job],'LOCAL_APPLIED',now)
  const better=worker(repo,async req=>offline(req))
  await better.drain(true)
  assert.equal(repo.state.schedule.blocks.length,1)
  await repo.command(action('more',repo.state.schedule.revision),state=>{
    const item=newItem('bad','故障任务','FLEXIBLE',state.schedule.preferences)
    item.estimatedMinutes=item.remainingMinutes=10
    state.schedule.items.push(item)
  })
  const failure=async()=>{throw Error('unavailable')}
  let clock=now
  const broken=new Maintenance(repo,failure,failure,async()=>{},uid,()=>{},()=>clock)
  for(let i=0;i<6;i++){await broken.drain(); clock+=2*MINUTE}
  const row=(await db.rows("SELECT * FROM outbox_events WHERE id='more:REPLAN'"))[0]
  assert.equal(row.status,'FAILED')
  assert.equal(row.last_error_code,'PLAN_RETRY')
  assert.equal(row.retry_count,5)
})

test('broad recovery excludes only the twice-missed task, not every movable task',async()=>{
  const {improve}=await import('../../frontend/entry/src/main/ets/domain/Horizon.ts')
  const {emptyState,snapshot}=await import('../../frontend/entry/src/main/ets/domain/State.ts')
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  s.preferences.breakMinutes=0
  for(const id of ['urgent','other','hold']){
    const i=newItem(id,id,'FLEXIBLE',s.preferences)
    i.estimatedMinutes=i.remainingMinutes=60
    i.prioritySource='USER';i.priority=id==='urgent'?100:10
    if(id==='urgent')i.deadlineAt=iso(now+2*h)
    else s.blocks.push(newBlock(id+'-b',i,now+(id==='other'?1:2)*h,now+(id==='other'?2:3)*h))
    s.items.push(i)
  }
  const request={snapshot:snapshot(state,now),requestId:'a',baseRevision:0,affectedItemIds:['urgent'],reason:'ITEM_CHANGED'}
  const result=offline(request)
  const seen=[]
  const next=await improve({request,result,fallback:false},async req=>{
    seen.push(req.affectedItemIds)
    return offline(req)
  },async req=>offline(req),uid,()=>true,['hold'])
  assert.deepEqual(seen,[['urgent','other']])
  assert.ok(!next.result.operations.some(o=>o.blockId==='hold-b'))
  assert.equal(next.result.unscheduled.length,0)
  assert.ok(next.result.operations.some(o=>o.block?.itemId==='urgent'))
})
