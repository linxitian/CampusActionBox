import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,action,now} from './db.mjs'
import {newItem,policy,snapshot} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {calendar,dateKey,MINUTE,DAY,ms} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {onlyUntimed,previewRequest,confirmDraft,overlay} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import {dayView,tasks,windowLabel} from '../../frontend/entry/src/main/ets/domain/Views.ts'
import {planningReason} from '../../frontend/entry/src/main/ets/domain/PlanView.ts'
import {semester,saveTerm} from '../../frontend/entry/src/main/ets/domain/Settings.ts'
import {unpack,pack} from '../../frontend/entry/src/main/ets/domain/Backup.ts'
import {editData,saveFields} from '../../frontend/entry/src/main/ets/domain/Editor.ts'
import {initialQuick,quickSave} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {activatePending,emptyTime,hidePending,inferTextTiming,needsTextParse,pendingItems,pendingWindow,pointGroups,partialDraft,startPoints,textDraft,upgradePreview,
  guidanceFor,pendingOnDay} from '../../frontend/entry/src/main/ets/domain/Pending.ts'
import {cancelMany} from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import {changeCard} from '../../frontend/entry/src/main/ets/domain/ChangeView.ts'
import {participate,workingDraft} from '../../frontend/entry/src/main/ets/domain/Dialogue.ts'
import {canSplit} from '../../frontend/entry/src/main/ets/domain/AutoSteps.ts'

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

test('selecting a subset of pending items supports batch ignore, subset supplement, and atomic batch delete with undo',async()=>{
  const db=new DB(),r=await start(db,repairAfterCommand)
  const a=newItem('a','班会','FIXED',r.state.schedule.preferences)
  a.pendingTime={...emptyTime(),localDate:'2026-11-30',startMinute:600}
  a.reminderMinutes=10
  const b=newItem('b','算法课','COURSE',r.state.schedule.preferences)
  b.pendingCourses=[{id:'slotb',semesterId:null,weekday:1,startPeriod:1,endPeriod:2,weeks:[1,2],teacher:'王',location:'B201',parity:null}]
  const c=newItem('c','交实验报告','FLEXIBLE',r.state.schedule.preferences)
  c.pendingTime=emptyTime()
  await commit(r,draft(r,[a,b,c]),'seed')
  assert.deepEqual(pendingItems(r.state.schedule).map(i=>i.id),['a','b','c'])

  // Batch ignore only selected subset ['a', 'c']; 'b' stays active.
  await r.updateLocal(s=>hidePending(s,['a','c','a'],true),now)
  assert.deepEqual(pendingItems(r.state.schedule,r.state.options.hiddenPending).map(i=>i.id),['b'])
  assert.deepEqual(r.state.options.hiddenPending.slice().sort(),['a','c'])
  // Restore only 'a'; 'c' remains ignored.
  await r.updateLocal(s=>hidePending(s,['a'],false),now)
  assert.deepEqual(pendingItems(r.state.schedule,r.state.options.hiddenPending).map(i=>i.id),['a','b'])
  assert.deepEqual(r.state.options.hiddenPending,['c'])

  // Supplement only selected subset ['a', 'c'], leaving 'b' out of the draft.
  const subset=r.state.schedule.items.filter(i=>['a','c'].includes(i.id))
  const subDraft=workingDraft(r.state,subset,'sub1')
  assert.deepEqual(subDraft.operations.map(o=>o.value.id),['a','c'])
  const fields=editData(r.state,'a','','',subDraft)
  fields.end='10:50'
  saveFields(r.state,fields,'interval',now,subDraft)
  await commit(r,subDraft,'subfill',{supplement:true,hash:''})
  assert.deepEqual(pendingItems(r.state.schedule).map(i=>i.id),['b','c'])
  assert.equal(r.state.schedule.blocks.length,1)

  // Atomic batch delete selected subset ['b', 'c'] (with duplicate ID) while 'a' stays untouched.
  const del=action('delbc',r.state.schedule.revision,'DELETE')
  del.description='已删除 2 项日程'
  assert.equal(await r.command(del,s=>{cancelMany(s,['b','c','b'],del.at,true)}),true)
  assert.equal(pendingItems(r.state.schedule).length,0)
  assert.equal(r.state.schedule.blocks.length,1)
  assert.ok(r.state.deleted.b && r.state.deleted.c && !r.state.deleted.a)
  const log=await r.findChange('delbc')
  const card=changeCard(log,r.state.schedule)
  assert.equal(card.canUndo,true)
  assert.equal(card.multiple,true)
  assert.equal(card.lines.length,2)

  // Reject deleting already-deleted items.
  await assert.rejects(()=>r.command(action('delagain',r.state.schedule.revision,'DELETE'),
    s=>{cancelMany(s,['b','c'],now,true)}),/所选内容已移除/)

  // Single undo atomically restores both 'b' and 'c' (with 'c' still in ignored list) and passes FK check.
  assert.equal(await r.undo(action('undodel',r.state.schedule.revision,'UNDO'),'delbc'),true)
  const reboot=await start(db,repairAfterCommand)
  assert.deepEqual(pendingItems(reboot.state.schedule).map(i=>i.id),['b','c'])
  assert.deepEqual(pendingItems(reboot.state.schedule,reboot.state.options.hiddenPending).map(i=>i.id),['b'])
  assert.ok(!reboot.state.deleted.b && !reboot.state.deleted.c)
  assert.deepEqual(await db.rows('PRAGMA foreign_key_check'),[])
})

test('auto-planning a dated pending task preserves its date window across steps, offline planning, persistence and undo',async()=>{
  const db=new DB(),r=await start(db,repairAfterCommand)
  const zone='Asia/Shanghai'
  const wDay=pendingWindow({...emptyTime(),localDate:'2026-12-02'},zone)
  assert.equal(windowLabel(wDay,zone),'限 12月2日')
  const wFrom=pendingWindow({...emptyTime(),localDate:'2026-12-02',startMinute:840},zone)
  assert.equal(windowLabel(wFrom,zone),'12月2日 14:00 起')
  const wRange=pendingWindow({...emptyTime(),localDate:'2026-12-02',startMinute:840,endMinute:1050},zone)
  assert.equal(windowLabel(wRange,zone),'12月2日 14:00–17:30')
  const wCross=pendingWindow({...emptyTime(),localDate:'2026-12-02',startMinute:1320,endMinute:60},zone)
  assert.equal(windowLabel(wCross,zone),'12月2日 22:00–12月3日 01:00')
  assert.equal(pendingWindow(emptyTime(),zone),null)

  const item=newItem('lib','去图书馆学习','PROJECT',r.state.schedule.preferences)
  item.pendingTime={...emptyTime(),localDate:'2026-12-02'}
  item.estimatedMinutes=item.remainingMinutes=131
  const s1={id:'s1',itemId:'lib',title:'确定学习内容与资料',description:'',estimatedMinutes:11,remainingMinutes:11,
    status:'PENDING',deadlineAt:null,sessionPolicy:policy(r.state.schedule.preferences),revision:1}
  const s2={id:'s2',itemId:'lib',title:'到图书馆学习',description:'',estimatedMinutes:120,remainingMinutes:120,
    status:'PENDING',deadlineAt:null,sessionPolicy:policy(r.state.schedule.preferences),revision:1}
  const d=draft(r,[item])
  d.operations.push({op:'UPSERT_STEP',value:s1,expectedRevision:null},{op:'UPSERT_STEP',value:s2,expectedRevision:null})
  d.dependencies=[{predecessorId:'s1',successorId:'s2'}]
  d.dependencyReplaceItemIds=['lib']
  await commit(r,d,'seedlib')

  // Simulate Preview "自动规划步骤" (activatePending -> participate -> offline solve)
  const planDraft=workingDraft(r.state,r.state.schedule.items,'planlib')
  const target=planDraft.operations.find(o=>o.op==='UPSERT_ITEM').value
  activatePending(target,zone)
  participate(target,r.state.schedule.preferences)
  assert.equal(target.pendingTime,null)
  assert.equal(target.executionWindows.length,1)
  assert.equal(windowLabel(target.executionWindows[0],zone),'限 12月2日')
  const sol=offline(previewRequest(r.state,planDraft,now,'solvelib'))
  assert.equal(sol.unscheduled.length,0)
  assert.ok(sol.operations.length>=2)
  assert.ok(sol.operations.every(o=>dateKey(ms(o.block.startAt),zone)==='2026-12-02' &&
    dateKey(ms(o.block.endAt),zone)==='2026-12-02'))
  const s1End=Math.max(...sol.operations.filter(o=>o.block.stepId==='s1').map(o=>ms(o.block.endAt)))
  const s2Start=Math.min(...sol.operations.filter(o=>o.block.stepId==='s2').map(o=>ms(o.block.startAt)))
  assert.ok(s1End<=s2Start)

  // Confirm persists executionWindows across restart and shows human-friendly reason; undo restores pendingTime.
  planDraft.plan=sol
  await commit(r,planDraft,'applylib',{supplement:true,hash:''})
  const reboot=await start(db,repairAfterCommand)
  const saved=reboot.state.schedule.items.find(i=>i.id==='lib')
  assert.equal(saved.pendingTime,undefined)
  assert.equal(saved.executionWindows.length,1)
  assert.ok(planningReason(reboot.state,saved,now).includes('仅在 12月2日 安排'))
  await reboot.undo(action('undolib',reboot.state.schedule.revision,'UNDO'),'confirmapplylib')
  const reverted=reboot.state.schedule.items.find(i=>i.id==='lib')
  assert.equal(reverted.pendingTime?.localDate,'2026-12-02')
  assert.equal(reverted.executionWindows.length,0)

  // workingDraft(..., whole=true, include=['u']) keeps localDate AND keeps estimatedMinutes null so breakdown can split.
  const u=newItem('u','读论文','FLEXIBLE',reboot.state.schedule.preferences)
  u.pendingTime={...emptyTime(),localDate:'2026-12-03'}
  await commit(reboot,draft(reboot,[u]),'seedu')
  const wholeDraft=workingDraft(reboot.state,reboot.state.schedule.items.filter(i=>i.id==='u'),'whole1',true,['u'])
  const wu=wholeDraft.operations.find(o=>o.op==='UPSERT_ITEM').value
  assert.equal(wu.pendingTime,null)
  assert.equal(wu.estimatedMinutes,null)
  assert.equal(windowLabel(wu.executionWindows[0],zone),'限 12月3日')
  assert.equal(canSplit(reboot.state.schedule,wholeDraft,wu,now),true)
})

test('raw-text imported task extracts date, time range, deadline cues and avoids building-number traps during offline planning',async()=>{
  const r=await start()
  const zone='Asia/Shanghai'
  // Building numbers like "17号楼" must never be misread as calendar dates.
  assert.equal(inferTextTiming('去17号楼拿快递',now,zone),null)
  assert.equal(inferTextTiming('背单词',now,zone),null)
  assert.equal(inferTextTiming('12月2日和12月4日复习',now,zone),null)

  // Bare day-of-month ("2号" on Nov 30 -> Dec 2) imported via raw text schedules strictly on Dec 2 offline.
  const raw=textDraft(r.state,'2号去图书馆学习','raw1','libraw')
  const item=raw.operations[0].value
  assert.equal(needsTextParse(item),true)
  activatePending(item,zone,now)
  participate(item,r.state.schedule.preferences,now)
  assert.equal(needsTextParse(item),false)
  assert.equal(item.executionWindows.length,1)
  assert.equal(windowLabel(item.executionWindows[0],zone),'限 12月2日')
  assert.equal(windowLabel({startAt:'2026-12-02T00:00:00+08:00',endAt:'2026-12-02T23:59:00+08:00'},zone),'限 12月2日')
  const sol=offline(previewRequest(r.state,raw,now,'solveraw'))
  assert.ok(sol.operations.length>=1)
  assert.ok(sol.operations.every(o=>dateKey(ms(o.block.startAt),zone)==='2026-12-02'))

  // Relative day + clock range ("明天下午2点到5点去图书馆学习") locks into Dec 1 14:00-17:00.
  const ranged=textDraft(r.state,'明天下午2点到5点去图书馆学习','raw2','lib2')
  const rItem=ranged.operations[0].value
  activatePending(rItem,zone,now)
  assert.equal(windowLabel(rItem.executionWindows[0],zone),'12月1日 14:00–17:00')

  // Deadline cue ("12月2日之前提交实验报告") sets deadlineAt instead of restricting execution to only Dec 2.
  const due=textDraft(r.state,'12月2日之前提交实验报告','raw3','lib3')
  const dItem=due.operations[0].value
  activatePending(dItem,zone,now)
  assert.equal(dItem.executionWindows.length,0)
  assert.equal(dateKey(ms(dItem.deadlineAt),zone),'2026-12-02')
})

test('single-date AVAILABLE overrides weekly PROTECTED and confirmDraft preserves tight out-of-hours coverage across later edits and undo',async()=>{
  const db=new DB(),r=await start(db,repairAfterCommand)
  const zone='Asia/Shanghai'
  const item=newItem('late','晚间复习','FLEXIBLE',r.state.schedule.preferences)
  item.estimatedMinutes=item.remainingMinutes=45
  item.executionWindows=[{startAt:'2026-12-02T21:00:00+08:00',endAt:'2026-12-02T22:30:00+08:00'}]
  const d=draft(r,[item])
  // Without a temporary single-date rule, default 09:00-21:00 blocks 21:00-22:30.
  assert.equal(offline(previewRequest(r.state,d,now,'blocked')).operations.length,0)
  // Add a temporary single-date AVAILABLE override (including overlapping weekly dinner 18:00-19:00 too).
  const temp=JSON.parse(JSON.stringify(r.state.schedule.preferences))
  temp.rules.push({weekday:null,localDate:'2026-12-02',startMinute:1260,endMinute:1350,kind:'AVAILABLE',weight:100,reason:'本次延长'})
  d.temporaryPreferences=temp
  const sol=offline(previewRequest(r.state,d,now,'extended'))
  assert.equal(sol.unscheduled.length,0)
  assert.equal(sol.operations.length,1)
  assert.equal(dateKey(ms(sol.operations[0].block.startAt),zone),'2026-12-02')
  d.plan=sol
  await commit(r,d,'save-late')

  // Weekly rules remain 09:00-21:00; only tight Dec 2 single-date override (21:00-21:45) is stored.
  const added=r.state.schedule.preferences.rules.filter(rule=>rule.localDate==='2026-12-02' && rule.kind==='AVAILABLE')
  assert.equal(added.length,1)
  assert.deepEqual([added[0].startMinute,added[0].endMinute],[1260,1305])
  assert.ok(r.state.schedule.preferences.rules.every(rule=>rule.localDate!==null || rule.kind!=='AVAILABLE' || rule.endMinute===1260))

  // A subsequent unrelated edit triggering repairAfterCommand MUST keep the 21:00-21:45 block ACTIVE.
  const other=newItem('other','普通待办','FLEXIBLE',r.state.schedule.preferences)
  other.pendingTime=emptyTime()
  await commit(r,draft(r,[other]),'unrelated')
  const reboot=await start(db,repairAfterCommand)
  const kept=reboot.state.schedule.blocks.find(b=>b.itemId==='late')
  assert.equal(kept.status,'ACTIVE')

  // Undo of the extended import removes both the block and the one-off Dec 2 rule.
  await reboot.undo(action('undo-unrelated',reboot.state.schedule.revision,'UNDO'),'confirmunrelated')
  await reboot.undo(action('undo-late',reboot.state.schedule.revision,'UNDO'),'confirmsave-late')
  assert.equal(reboot.state.schedule.preferences.rules.filter(rule=>rule.localDate==='2026-12-02').length,0)
})
