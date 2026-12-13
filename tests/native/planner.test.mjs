import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { offline,validatePlan,applyPlan,repairAfterCommand } from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import { subtract,availableMinutes,riskScore } from '../../frontend/entry/src/main/ets/domain/Availability.ts'
import { snapshot,emptyState,newItem,newBlock } from '../../frontend/entry/src/main/ets/domain/State.ts'
import { iso,ms,MINUTE } from '../../frontend/entry/src/main/ets/domain/Time.ts'
import { finish } from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import { start,action,now } from './db.mjs'
const fixture=n=>JSON.parse(fs.readFileSync(new URL('../../contracts/fixtures/'+n+'.json',import.meta.url),'utf8'))
test('golden interval, union and legal replan, no mutations',()=>{
  for (const c of fixture('algorithm-cases').intervalCases) {
    const span=([start,end])=>({start,end})
    assert.deepEqual(subtract(c.available.map(span),c.busy.map(span)),c.expectedFree.map(span))
  }
  const p=fixture('plan-request')
  const copy=structuredClone(p)
  assert.equal(validatePlan(p,fixture('plan-result')).length,1)
  const result=offline(p)
  assert.equal(result.operations.length,1)
  const updates=validatePlan(p,result)
  assert.equal(updates[0].id,'report-b')
  assert.deepEqual(copy,p)
  assert.equal(availableMinutes(p.snapshot,ms(p.snapshot.now),ms(p.snapshot.horizonEnd)),300)
  assert.equal(riskScore({...p.snapshot.items[2],prioritySource:'USER',priority:7},now,600,5),7)
})
test('foreign, stale, duplicate, fixed or missing workload are rejected atomically',()=>{
  const p=fixture('plan-request')
  const state=emptyState()
  state.schedule=structuredClone(p.snapshot)
  for (const data of [{blockId:'meeting-b'},{expectedRevision:4},{blockId:'x'},{startAt:'2026-11-30T10:00:00+08:00'},
    {startAt:'2026-11-30T13:01:00+08:00'},{op:'REMOVE_BLOCK'}]) {
    const r=fixture('plan-result')
    Object.assign(r.operations[0],data)
    assert.throws(()=>applyPlan(state,p,r,ms(p.snapshot.now)))
    assert.deepEqual(state.schedule,p.snapshot)
  }
  const r=fixture('plan-result')
  r.operations.push(r.operations[0])
  assert.throws(()=>validatePlan(p,r))
  assert.throws(()=>applyPlan(state,p,fixture('plan-result'),ms(p.snapshot.now)+5*60*MINUTE))
})
test('A03 A08 early completion releases only remaining time and no duplicate task',async()=>{
  const repo=await start(undefined,repairAfterCommand)
  const base=now+60*MINUTE
  await repo.command(action('x',0,'ADD',base),({schedule:s})=>{
    s.preferences.breakMinutes=0
    for (const [id,duration] of [['report',120],['review',60]]) {
      const i=newItem(id,id,'FLEXIBLE',s.preferences)
      i.estimatedMinutes=i.remainingMinutes=duration
      s.items.push(i)
      if (id==='report') s.blocks.push(newBlock('first',i,base,base+120*MINUTE))
    }
  })
  const time=base+60*MINUTE
  await repo.command(action('check',1,'FINISH',time),(state,a)=>finish(state,a,'report',null))
  const req={snapshot:snapshot(repo.state,time),baseRevision:2,reason:'TASK_COMPLETED',requestId:'p',affectedItemIds:['review']}
  const res=offline(req)
  assert.equal(res.operations[0].block.startAt,iso(time))
  assert.equal(res.operations[0].block.endAt,iso(time+60*MINUTE))
  await repo.command({...action('plan',2,'REPLAN',time),plan:res},state=>applyPlan(state,req,res,time))
  await repo.command(action('remove',3,'REMOVE',time),s=>{s.schedule.blocks[1].status='CANCELLED'})
  assert.equal(repo.state.schedule.items.length,2)
  assert.equal(repo.state.schedule.items[1].status,'PENDING')
})
test('A05 A10 dependency, daily limit and unavailable periods',()=>{
  const p=fixture('plan-request')
  const s=p.snapshot
  const i=s.items[2]
  s.blocks=[]
  s.steps=['a','b'].map(id=>({id,itemId:i.id,title:id,estimatedMinutes:40,remainingMinutes:40,
    status:'PENDING',deadlineAt:null,description:'',revision:1,sessionPolicy:i.sessionPolicy}))
  s.dependencies=[{predecessorId:'a',successorId:'b'}]
  s.preferences.maxDailyTaskMinutes=35
  let res=offline(p)
  assert.equal(res.operations.length,0)
  assert.equal(res.unscheduled[1].reason,'DEPENDENCY')
  s.preferences.maxDailyTaskMinutes=90
  s.preferences.breakMinutes=15
  res=offline(p)
  const blocks=validatePlan(p,res)
  assert.equal(blocks.length,2)
  assert.ok(ms(blocks[1].startAt)>=ms(blocks[0].endAt)+15*MINUTE)
  assert.ok(ms(blocks[1].endAt)<=ms(i.deadlineAt))
})
