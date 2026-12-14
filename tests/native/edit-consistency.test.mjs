import {test} from 'node:test'
import assert from 'node:assert/strict'
import {now,action,start,DB} from './db.mjs'
import {newItem,policy,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {emptyTime} from '../../frontend/entry/src/main/ets/domain/Pending.ts'
import {editData,saveFields} from '../../frontend/entry/src/main/ets/domain/Editor.ts'
import {availableAssignments,initialQuick,quickSave} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {MINUTE} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {removeStep,finish} from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import {assertDomain} from '../../frontend/entry/src/main/ets/domain/Rules.ts'
import {pack,unpack} from '../../frontend/entry/src/main/ets/domain/Backup.ts'

test('unestimated draft can be assigned manually to a valid slot without creating another task',async()=>{
  const db=new DB(),r=await start(db)
  await r.command(action('seed'),({schedule:s})=>{
    const i=newItem('p','背单词','FLEXIBLE',s.preferences)
    i.pendingTime=emptyTime()
    s.items.push(i)
  })
  assert.deepEqual(availableAssignments(r.state,now).map(i=>i.id),['p'])
  const f=initialQuick(r.state,'',now+60*MINUTE,now+95*MINUTE)
  f.assign='p'
  await r.command(action('assign',1),(s,a)=>quickSave(s,a,f,0,'other','slot'))
  const s=(await start(db)).state.schedule
  assert.equal(s.items.length,1)
  assert.equal(s.blocks[0].itemId,'p')
  assert.equal(s.items[0].estimatedMinutes,35)
  assert.equal(s.items[0].remainingMinutes,35)
  assert.ok(!s.items[0].pendingTime)
  assert.equal(availableAssignments(r.state,now+62*MINUTE).length,0)
  await r.undo(action('undo',2,'UNDO'),'assign')
  assert.ok(r.state.schedule.items[0].pendingTime)
})

test('course edits drop only nonmatching exceptions, undo restores them across restart',async()=>{
  const db=new DB(),r=await start(db)
  await r.command(action('seed'),({schedule:s})=>{
    s.items.push(newItem('c','微积分','COURSE',s.preferences))
    s.semesters.push({id:'t',name:'秋季',week1Monday:'2026-11-30',weekCount:8,timezone:'Asia/Shanghai',
      periods:[{periodNo:1,startMinute:480,endMinute:525}]})
    s.courseRules.push({id:'r',itemId:'c',semesterId:'t',weekday:1,startPeriod:1,endPeriod:1,weeks:[1,2,3],
      location:null,teacher:null,revision:1})
    for(const day of ['2026-11-30','2026-12-07'])s.courseExceptions.push({id:day,ruleId:'r',originalLocalDate:day,
      action:'CANCEL',startAt:null,endAt:null,location:null,revision:1})
  })
  const apply=async(fields,id)=>r.command(action(id,r.state.schedule.revision,'EDIT'),s=>{
    const form=editData(s,'c','r','')
    Object.assign(form,fields)
    saveFields(s,form,'',now)
  })
  await apply({weeks:'2-3'},'weeks')
  assert.deepEqual(r.state.schedule.courseExceptions.map(x=>x.id),['2026-12-07'])
  await r.undo(action('undo',2,'UNDO'),'weeks')
  assert.equal((await start(db)).state.schedule.courseExceptions.length,2)
  await apply({weekday:'3'},'day')
  assert.equal((await start(db)).state.schedule.courseExceptions.length,0)
})

function project({schedule:s}){
  const i=newItem('p','报告','PROJECT',s.preferences)
  i.estimatedMinutes=i.remainingMinutes=40
  s.items.push(i)
  for(const id of ['a','b'])s.steps.push({id,itemId:'p',title:id,description:'',status:'PENDING',estimatedMinutes:20,
    remainingMinutes:20,deadlineAt:null,sessionPolicy:policy(s.preferences),revision:1})
  s.dependencies.push({predecessorId:'a',successorId:'b'})
}
test('undo never restores a duplicate or a cancelled predecessor',async()=>{
  const db=new DB(),r=await start(db)
  await r.command(action('add'),project)
  await r.command(action('clear',1),s=>{s.schedule.dependencies=[]})
  await r.command(action('re-add',2),s=>s.schedule.dependencies.push({predecessorId:'a',successorId:'b'}))
  await r.undo(action('undo',3,'UNDO'),'clear')
  assert.equal(r.state.schedule.dependencies.length,1)
  await r.command(action('clear2',r.state.schedule.revision),s=>{s.schedule.dependencies=[]})
  await r.command(action('remove',r.state.schedule.revision),s=>removeStep(s,s.schedule.steps[0],now))
  await assert.rejects(r.undo(action('reject',r.state.schedule.revision,'UNDO'),'clear2'),/关联步骤/)
  assert.deepEqual(r.state.schedule.dependencies,[])
  const invalid=copy(r.state.schedule)
  invalid.dependencies.push({predecessorId:'a',successorId:'b'})
  assert.throws(()=>assertDomain(invalid))
  await db.run("INSERT INTO step_dependencies VALUES ('p','a','b')")
  assert.deepEqual((await start(db)).state.schedule.dependencies,[])
})
test('backup tolerates five minutes of clock skew and rejects counting total and step durations together',async()=>{
  const r=await start()
  await r.command(action('seed'),project)
  for(const [j,id] of ['a','b'].entries())
    await r.command(action('finish-'+id,j+1,'STEP_FINISH',now+4*MINUTE),(s,a)=>finish(s,a,'p',id))
  const data=JSON.parse(pack(r.state,now+4*MINUTE))
  assert.equal(unpack(JSON.stringify(data),now,'Asia/Shanghai').completions.length,3)
  data.completions[0].actualMinutes=15
  data.completions.find(e=>!e.stepId).actualMinutes=40
  assert.throws(()=>unpack(JSON.stringify(data),now,'Asia/Shanghai'),/总用时/)
})
