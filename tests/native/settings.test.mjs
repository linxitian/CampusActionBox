import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,now,action} from './db.mjs'
import {semester,saveTerm,applyPrefs,ruleFields,applyWindow,compactRules} from '../../frontend/entry/src/main/ets/domain/Settings.ts'
import {availableMinutes} from '../../frontend/entry/src/main/ets/domain/Availability.ts'
import {calendar,MINUTE,at,DAY,occupied,ms} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {newItem,newBlock,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {moveSlot,deleteSlot} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {inbox} from '../../frontend/entry/src/main/ets/domain/Inbox.ts'
import {repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'

test('A12 actual course times, single change, course protection, lock blocking, restore from SQL', async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  const term=semester("X","合成学期","2026-11-23","13","08:00-08:45\n08:55-09:40","Asia/Shanghai")
  assert.throws(()=>semester('X','不对','2026-11-24','3','08:00-08:45','Asia/Shanghai'))
  assert.throws(()=>semester('X','不对','2026-11-23','3','08:00-08:45,08:20-09:05','Asia/Shanghai'))
  await repo.command(action('new'),state=>{
    saveTerm(state,term)
    const s=state.schedule
    s.items.push(newItem('course','合成','COURSE',s.preferences))
    s.courseRules.push({id:'R',itemId:'course',semesterId:'X',weekday:1,startPeriod:1,endPeriod:2,weeks:[2,4,6],
      location:'A',teacher:null,revision:1})
    const t=newItem('lock','合成锁定','FLEXIBLE',s.preferences)
    t.estimatedMinutes=t.remainingMinutes=60
    s.items.push(t)
    s.blocks.push({...newBlock('l',t,now+DAY,now+DAY+60*MINUTE),mobility:'LOCKED'})
  })
  await repo.command(action('move',1,'MOVE'),(s,a)=>moveSlot(s,a,'R:2026-11-30',now,now+DAY,now+DAY+100*MINUTE,'e'))
  const after=await start(db,repairAfterCommand)
  const first=calendar(after.state.schedule,now,now+7*DAY)
  assert.equal(first.length,2)
  assert.equal(first.find(b=>b.id==='l').status,'BLOCKED')
  assert.equal(first.filter(b=>b.source==='COURSE').length,1)
  assert.equal(inbox(after.state,[],[],now).filter(n=>n.id.startsWith('lock:')).length,1)
  await after.command(action('delete',2),(s,a)=>deleteSlot(s,a,'R:2026-11-30',now+DAY,false,'e2'))
  assert.equal(after.state.schedule.blocks[0].status,'ACTIVE')
  assert.equal(calendar(after.state.schedule,now,now+30*DAY).filter(b=>b.source==='COURSE').length,2)
  assert.equal(after.state.schedule.courseExceptions.length,1)
})

test('A10 weekday, weekend, one-off, midnight, disable, hard curfew',async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  let p=copy(repo.state.schedule.preferences)
  p=applyWindow(p,{...ruleFields(),from:'20:00',to:'10:00',days:[1],label:'睡眠'})
  const days=compactRules(p.rules).filter(g=>g.rule.reason==='睡眠')
  assert.equal(days.length,2)
  assert.deepEqual(days.map(g=>g.days),[[1],[2]])
  const blocked=applyWindow(p,{...ruleFields(),date:'2026-11-30',from:'09:00',to:'10:30'})
  await repo.command(action('start'),s=>{
    const t=newItem('task','复习','FLEXIBLE',p)
    t.estimatedMinutes=t.remainingMinutes=60
    s.schedule.items.push(t)
    s.schedule.blocks.push(newBlock('b',t,now+60*MINUTE,now+120*MINUTE))
  })
  await repo.command(action('change',1),(s)=>applyPrefs(s,blocked))
  assert.ok(!occupied(repo.state.schedule.blocks[0]))
  assert.equal(availableMinutes(repo.state.schedule,now,now+150*MINUTE),0)
  await repo.updateLocal(s=>{s.options.nickname='新称呼'},now+1)
  const reload=await start(db)
  assert.equal(reload.state.options.nickname,'新称呼')
  assert.equal(reload.state.schedule.revision,2)
  assert.equal(availableMinutes(reload.state.schedule,now+DAY,now+DAY+120*MINUTE),0)
})

test('resolving a class exception edits the draft only, validates week and supports replacing the same operation',async()=>{
  const {changeClass,changeForm}=await import('../../frontend/entry/src/main/ets/domain/CourseDraft.ts')
  const {overlay}=await import('../../frontend/entry/src/main/ets/domain/Draft.ts')
  const r=await start()
  const s=r.state.schedule
  s.semesters.push(semester('term','学期','2026-11-23','8','08:00-08:45','Asia/Shanghai'))
  s.items.push(newItem('course','测试课','COURSE',s.preferences))
  s.courseRules.push({id:'R',itemId:'course',weekday:1,startPeriod:1,endPeriod:1,weeks:[2,4,6],revision:1,
    semesterId:'term',teacher:null,location:'B001'})
  const d={id:'proposal',baseRevision:0,draftRevision:1,operations:[],dependencies:[],dependencyReplaceItemIds:[],
    ambiguities:[{field:'courseException',targetId:'course',blocking:true,message:'待核对',
      courseChange:{action:'MOVE',location:'A209',originalLocalDate:null,startAt:null,endAt:null}}],plan:null}
  const f=changeForm(s,d,'',0)
  assert.equal(f.place,'A209')
  f.original='2026-12-07'
  f.start='2026-12-01 13:00'
  f.end='2026-12-01 14:30'
  assert.throws(()=>changeClass(s,d,f,'e',now),/位置/)
  assert.equal(d.ambiguities.length,1)
  f.original='2026-11-30'
  changeClass(s,d,f,'e',now)
  assert.equal(s.courseExceptions.length,0)
  assert.equal(d.ambiguities.length,0)
  const proposed=overlay(r.state,d,now)
  assert.equal(calendar(proposed.schedule,now,now+7*DAY)[0].place,'A209')
  const correction=changeForm(s,d,'e')
  correction.action='CANCEL'
  changeClass(s,d,correction,'e2',now)
  assert.equal(d.operations.length,1)
  assert.equal(calendar(overlay(r.state,d,now).schedule,now,now+7*DAY).length,0)
  assert.equal(calendar(s,now,now+7*DAY).length,1)
})
