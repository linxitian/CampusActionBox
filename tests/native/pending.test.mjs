import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,action,now} from './db.mjs'
import {newItem,snapshot} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {calendar,MINUTE,DAY,ms} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {onlyUntimed,previewRequest,confirmDraft,overlay} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import {dayView,tasks} from '../../frontend/entry/src/main/ets/domain/Views.ts'
import {semester,saveTerm} from '../../frontend/entry/src/main/ets/domain/Settings.ts'
import {unpack,pack} from '../../frontend/entry/src/main/ets/domain/Backup.ts'
import {editData,saveFields} from '../../frontend/entry/src/main/ets/domain/Editor.ts'
import {initialQuick,quickSave} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {emptyTime,hidePending,pendingItems,pointGroups,partialDraft,startPoints,textDraft,upgradePreview,
  guidanceFor,pendingOnDay} from '../../frontend/entry/src/main/ets/domain/Pending.ts'

function draft(repo,items) {
  const d=partialDraft(repo.state,items,'testdraft')
  for(const op of d.operations)op.expectedRevision=null
  return d
}
async function commit(r,d,id='first',additional={}) {
  const rec={id,version:1,hash:'hash'+id,text:'文字',images:[],referenceAt:null,previous:null,
    status:'READY',createdAt:now,updatedAt:now,draft:d,...additional}
  if(!onlyUntimed(d)&&!d.planDeferred)d.plan=offline(previewRequest(r.state,d,now,'solve'+id))
  const a={...action('confirm'+id,r.state.schedule.revision,'IMPORT'),draftId:id,draftVersion:1}
  await r.saveDraft(rec,0)
  return r.command(a,(s,cmd)=>confirmDraft(s,cmd,rec))
}

test('a point has no duration, survives restart, hiding, backup and gets a real interval only after confirmation',async()=>{
  const db=new DB(),r=await start(db,repairAfterCommand)
  const i=newItem('i','班会','FIXED',r.state.schedule.preferences)
  i.pendingTime={...emptyTime(),localDate:'2026-11-30',startMinute:600}
  i.reminderMinutes=10
  const d=draft(r,[i])
  const initial=dayView(r.state,now,'').available
  assert.equal(onlyUntimed(d),true)
  assert.equal(await commit(r,d),true)
  let reboot=await start(db,repairAfterCommand)
  assert.equal(reboot.state.lastPlan,null)
  assert.equal((await reboot.claim('REPLAN',now)).length,0)
  assert.equal(reboot.state.reminders.find(v=>v.desired==='SCHEDULED').at,now+110*MINUTE)
  const day=dayView(reboot.state,now,'')
  assert.equal(day.available,initial)
  assert.equal(day.untimed[0].title,'班会')
  await reboot.updateLocal(s=>hidePending(s,['i'],true),now)
  reboot=await start(db)
  assert.equal(pendingItems(reboot.state.schedule,reboot.state.options.hiddenPending).length,0)
  assert.equal(startPoints(reboot.state.schedule,'2026-11-30')[0].minute,600)
  assert.equal(reboot.state.schedule.blocks.length,0)
  const restored=unpack(pack(reboot.state,now),now,'Asia/Shanghai')
  assert.equal(startPoints(restored.schedule,'2026-11-30')[0].itemId,'i')
  await reboot.updateLocal(s=>hidePending(s,['i'],false),now)
  const extra=partialDraft(reboot.state,pendingItems(reboot.state.schedule),'complete')
  const fields=editData(reboot.state,'i','','',extra)
  fields.end='10:50'
  saveFields(reboot.state,fields,'interval',now,extra)
  assert.equal(reboot.state.schedule.blocks.length,0)
  assert.equal(overlay(reboot.state,extra,now).schedule.blocks.length,1)
  await commit(reboot,extra,'fill',{supplement:true,hash:''})
  const after=await start(db)
  assert.equal(pendingItems(after.state.schedule).length,0)
  assert.equal(after.state.sources.length,1)
  assert.equal(after.state.sourceIds.i,'first')
  assert.equal(after.state.schedule.blocks.length,1)
  assert.equal(after.state.reminders.filter(r=>r.desired==='SCHEDULED').length,1)
  assert.equal(ms(after.state.schedule.blocks[0].endAt),now+170*MINUTE)
  await after.undo(action('redo',2,'UNDO'),'confirmfill')
  assert.equal(after.state.schedule.blocks.length,0)
  assert.equal(pendingItems(after.state.schedule).length,1)
})

test('original text and original images can be imported without deadlines, estimates, a solver or a forced plan',async()=>{
  const db=new DB(),r=await start(db)
  const d=textDraft(r.state,'交表','t','note')
  await commit(r,d)
  await commit(r,textDraft(r.state,'','picture','file',1),'image',
    {images:['local-private.jpg'],keepSourceImage:true,text:''})
  const reboot=await start(db)
  assert.equal(reboot.state.sources[1].images.length,1)
  assert.equal(pendingItems(reboot.state.schedule).length,2)
  assert.equal(reboot.state.reminders.length,0)
  assert.equal(tasks(reboot.state.schedule,now).length,2)
  const req={requestId:'new',reason:'APP_RESUMED',snapshot:snapshot(reboot.state,now),affectedItemIds:[],baseRevision:2}
  const sol=offline(req)
  assert.deepEqual(sol.operations,[])
  assert.deepEqual(sol.unscheduled,[])
  assert.equal((await db.rows("SELECT count(*) AS total FROM plan_runs"))[0].total,0)
})

test('legacy course preview is editable and becomes real rules in the same transaction as semester setup',async()=>{
  const db=new DB(),r=await start(db)
  const item=newItem('physics','大学物理','COURSE',r.state.schedule.preferences)
  const d=draft(r,[item])
  for(const [id,weeks,teacher] of [['one',[1,2],'甲'],['two',[3,4],'乙']]){
    d.operations.push({op:'UPSERT_COURSE_RULE',expectedRevision:null,value:{id,semesterId:'unbound',itemId:item.id,
      weekday:1,startPeriod:1,endPeriod:2,weeks,teacher,location:'A101',revision:1}})
  }
  d.ambiguities.push({targetId:item.id,field:'semesterId',message:'缺少学期起点',blocking:true})
  assert.ok(upgradePreview(r.state,d,()=> 'x'))
  assert.equal(onlyUntimed(d),true)
  assert.equal(d.ambiguities.length,0)
  assert.equal(d.operations[0].value.pendingCourses.length,2)
  assert.ok(guidanceFor(r.state.schedule,d.operations[0].value).missing.includes('开学周一'))
  await commit(r,d)
  const reboot=await start(db)
  const term=semester('term','本学期','2026-11-23','16','09:00-09:45,09:55-10:40','Asia/Shanghai')
  await reboot.command(action('term',1,'SEMESTER'),s=>saveTerm(s,term))
  const after=await start(db)
  assert.deepEqual(after.state.schedule.courseRules.map(q=>q.teacher),['甲','乙'])
  assert.equal(pendingItems(after.state.schedule).length,0)
  assert.equal(calendar(after.state.schedule,now,now+DAY).length,1)
  assert.deepEqual(await db.rows('PRAGMA foreign_key_check'),[])
  await after.undo(action('undo',2,'UNDO'),'term')
  assert.equal(after.state.schedule.courseRules.length,0)
  assert.equal((await start(db)).state.schedule.items[0].pendingCourses.length,2)
})

test('multi-turn calendar completion makes all confirmed courses visible, undo removes the new calendar',async()=>{
  const db=new DB(),r=await start(db)
  const i=newItem('course','数据结构','COURSE',r.state.schedule.preferences)
  const d=draft(r,[i])
  d.calendar=semester('C','本学期','2026-11-23','16','08:30-09:15,09:25-10:10','Asia/Shanghai')
  d.operations.push({op:'UPSERT_COURSE_RULE',expectedRevision:null,value:{id:'R',semesterId:'C',itemId:'course',
    weekday:1,startPeriod:1,endPeriod:2,weeks:[1,2],teacher:'林',location:'A101',revision:1}})
  assert.equal(r.state.schedule.semesters.length,0)
  await commit(r,d)
  const reboot=await start(db)
  assert.equal(reboot.state.options.termId,'C')
  assert.equal(calendar(reboot.state.schedule,now,now+DAY).length,1)
  assert.equal(reboot.state.reminders.length,1)
  await reboot.undo(action('rev',1,'UNDO'),'confirmfirst')
  assert.equal((await start(db)).state.schedule.semesters.length,0)
  assert.deepEqual(await db.rows('PRAGMA foreign_key_check'),[])
})

test('a known day but no clock is listed only on that day, quick points group visually only',async()=>{
  const r=await start()
  const day='2026-11-30'
  for(let j=0;j<2;j++){
    const x=initialQuick(r.state,'',now+j*MINUTE,now+60*MINUTE)
    x.title='约见'+j;x.end=''
    await r.command(action('add'+j,j), (s,a)=>quickSave(s,a,x,now,'i'+j,'x'+j))
  }
  assert.equal(r.state.schedule.blocks.length,0)
  assert.equal(pointGroups(r.state.schedule,[day])[0].points.length,2)
  assert.equal(pendingOnDay(r.state.schedule,day).length,2)
  assert.equal(pendingOnDay(r.state.schedule,'2026-12-01').length,0)
})

test('a valid fixed appointment remains saveable if planners are unavailable',async()=>{
  const r=await start()
  const i=newItem('i','讲座','FIXED',r.state.schedule.preferences)
  const d=draft(r,[i])
  d.planDeferred=true
  d.operations.push({op:'UPSERT_BLOCK',expectedRevision:null,value:{id:'slot',itemId:'i',stepId:null,
    startAt:new Date(now+MINUTE).toISOString(),endAt:new Date(now+60*MINUTE).toISOString(),
    status:'ACTIVE',source:'AI',mobility:'IMMUTABLE',revision:1}})
  await commit(r,d)
  assert.equal(r.state.schedule.blocks.length,1)
  assert.equal(r.state.lastPlan,null)
})
