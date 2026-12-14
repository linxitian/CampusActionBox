import {test} from 'node:test'
import assert from 'node:assert/strict'
import {now,action,start} from './db.mjs'
import {emptyState,newItem,newBlock,snapshot,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {iso,ms,MINUTE} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {executionMinutes,freeDays} from '../../frontend/entry/src/main/ets/domain/Availability.ts'
import {offline,validatePlan,repairAfterCommand,checkManualSlot} from '../../frontend/entry/src/main/ets/domain/Planner.ts'

const t=n=>now+n*MINUTE
function project(state, count=3){
  const s=state.schedule
  const i=newItem('p','报告','PROJECT',s.preferences)
  i.remainingMinutes=i.estimatedMinutes=count*30
  s.items.push(i)
  for(let j=0;j<count;j++){
    const id='s'+j
    s.steps.push({id,title:id,itemId:i.id,estimatedMinutes:30,remainingMinutes:30,sessionPolicy:i.sessionPolicy,
      status:'PENDING',deadlineAt:null,description:'',revision:1})
    if(j)s.dependencies.push({predecessorId:'s'+(j-1),successorId:id})
    s.blocks.push({...newBlock('b'+j,i,t(60+j*40),t(90+j*40)),stepId:id})
  }
  return i
}
const req=(state,at=now)=>({requestId:'edge',snapshot:snapshot(state,at,1),baseRevision:state.schedule.revision,
                            reason:'MANUAL',affectedItemIds:[]})
test('clock ticks never allocate a tail or invalidate planned successors',()=>{
  for(const elapsed of [0,1,12,29.5]){
    const state=emptyState(now,'Asia/Shanghai')
    project(state)
    const at=t(60+elapsed)
    const q=req(state,at),s=state.schedule
    assert.equal(executionMinutes(s,'p',at),90)
    assert.equal(freeDays(s,at,t(600))[0].budget,360-90+Math.floor(elapsed))
    checkManualSlot(s,s.blocks[1],at)
    const result=offline(q)
    validatePlan(q,result)
    assert.deepEqual(result.operations,[])
    assert.deepEqual(result.unscheduled,[])
    repairAfterCommand(copy(state),state,action('unrelated',0,'EDIT',at))
    assert.deepEqual(s.blocks.map(b=>b.status),['ACTIVE','ACTIVE','ACTIVE'])
    assert.equal(s.steps[0].remainingMinutes,30)
  }
})

test('offline considers preferred starts inside open slots without stacking weights',()=>{
  const state=emptyState(now,'Asia/Shanghai')
  const s=state.schedule
  const item=newItem('a','课题','FLEXIBLE',s.preferences)
  item.estimatedMinutes=item.remainingMinutes=45
  s.items.push(item)
  s.preferences.rules=s.preferences.rules.filter(r=>r.kind==='AVAILABLE')
  for(const [hour,weight] of [[13,50],[13,50],[17,80]])
    s.preferences.rules.push({kind:'PREFERRED',weekday:1,localDate:null,startMinute:hour*60,endMinute:hour*60+60,weight,reason:''})
  const plan=()=>{const r=req(state);return ms(validatePlan(r,offline(r))[0].startAt)}
  assert.equal(plan(),t(9*60))
  item.deadlineAt=iso(t(6*60))
  assert.equal(plan(),t(5*60))
  item.deadlineAt=iso(t(2*60))
  assert.equal(plan(),t(60))
})

test('snapshot retains the end of the buffer around a just-ended meeting',()=>{
  const state=emptyState(now,'Asia/Shanghai')
  const s=state.schedule
  s.preferences.bufferMinutes=15
  const i=newItem('a','课题','FLEXIBLE',s.preferences)
  i.remainingMinutes=i.estimatedMinutes=30
  const f=newItem('f','会议','FIXED',s.preferences)
  s.items.push(i,f)
  s.blocks.push(newBlock('fixed',f,now,t(55)))
  const r=req(state,t(60))
  assert.equal(ms(validatePlan(r,offline(r))[0].startAt),t(70))
  assert.equal(snapshot(state,t(71)).blocks.length,0)
})

test('lost predecessor blocks only the impossible lock; unrelated plans still validate',async()=>{
  const r=await start(undefined,repairAfterCommand)
  await r.command(action('seed'),s=>{
    project(s,2)
    s.schedule.blocks[1].mobility='LOCKED'
    const task=newItem('other','其他任务','FLEXIBLE',s.schedule.preferences)
    task.estimatedMinutes=task.remainingMinutes=30
    s.schedule.items.push(task)
  })
  await r.command(action('concert',1),({schedule:s})=>{
    const event=newItem('lecture','讲座','FIXED',s.preferences)
    s.items.push(event)
    s.blocks.push(newBlock('busy',event,t(60),t(95)))
  })
  const [a,b]=r.state.schedule.blocks
  assert.equal(a.status,'INVALIDATED')
  assert.equal(b.mobility,'LOCKED')
  assert.equal(b.status,'BLOCKED')
  assert.equal(ms(b.startAt),t(100))
  const q=req(r.state)
  const plan=offline(q)
  assert.ok(validatePlan(q,plan).some(o=>o.itemId==='other'))
  await r.command(action('remove-event',2),({schedule:s})=>{
    s.items.find(i=>i.id==='lecture').status='CANCELLED'
    s.blocks.find(x=>x.id==='busy').status='CANCELLED'
  })
  const next=req(r.state)
  assert.equal(r.state.schedule.blocks[1].status,'ACTIVE')
  assert.equal(ms(validatePlan(next,offline(next)).find(x=>x.stepId==='s0').endAt),t(90))
})

test('a locked successor forces early work even with late preferences or a later prior session',()=>{
  const state=emptyState(now,'Asia/Shanghai')
  project(state,2)
  const s=state.schedule
  s.blocks[1].mobility='LOCKED'
  s.blocks[0].startAt=iso(t(240));s.blocks[0].endAt=iso(t(270))
  s.preferences.rules.push({kind:'PREFERRED',weekday:1,localDate:null,startMinute:1080,endMinute:1260,weight:100,reason:''})
  const q=req(state),out=offline(q)
  assert.equal(out.solverStatus,'FALLBACK')
  assert.equal(ms(validatePlan(q,out)[0].endAt),t(90))
})
test('preserving a legal old time is optional in the device planner',()=>{
  const state=emptyState(now,'Asia/Shanghai')
  const s=state.schedule
  project(state,1)
  s.preferences.rules.push({kind:'PREFERRED',weekday:1,localDate:null,startMinute:960,endMinute:1020,weight:80,reason:''})
  assert.deepEqual(offline(req(state)).operations,[])
  s.preferences.preserveExistingPlans=false
  const q=req(state)
  assert.equal(ms(validatePlan(q,offline(q))[0].startAt),t(8*60))
})
