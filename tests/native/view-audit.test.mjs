import {test} from 'node:test'
import assert from 'node:assert/strict'
import {now,action} from './db.mjs'
import {newItem,newBlock,emptyState,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {axisMarks,dragOffset,dayView,calendarColors,layout} from '../../frontend/entry/src/main/ets/domain/Views.ts'
import {finish} from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import {MINUTE,DAY} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {changedTargets,drop,draftRules,overlay} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {partialDraft,setDraftCalendar} from '../../frontend/entry/src/main/ets/domain/Pending.ts'
import {calendarInput} from '../../frontend/entry/src/main/ets/domain/Settings.ts'

test('axis avoids current time, nearby hours and adjacent period labels; drag keeps visual height',()=>{
  const periods=Array.from({length:12},(_,i)=>({periodNo:i+1,startMinute:480+i*50,endMinute:525+i*50}))
  for(const time of [0,664,712,731,800,1421,1439]){
    const marks=axisMarks(periods,time,.89)
    const top=Math.max(0,Math.min(1440*.89-18,time*.89-9))
    const labels=[...marks,{top,height:18}].sort((a,b)=>a.top-b.top)
    assert.ok(labels.every((x,j)=>!j || x.top>=labels[j-1].top+labels[j-1].height+1))
    assert.equal(marks.filter(x=>x.period).length,12)
  }
  assert.ok(dragOffset(600,660,-1,1000,.89)<=60*.89-19)
  assert.equal(dragOffset(0,60,-1,-440,.89),0)
})
test('group metadata includes non-first blocked locks and colors survive additions and removals',()=>{
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  for(const id of ['i','h','g','f','e','d','c']){
    const i=newItem(id,id,'FLEXIBLE',s.preferences)
    s.items.push(i)
    s.blocks.push(newBlock(id,i,now,now+10*MINUTE))
  }
  s.blocks[5].mobility='LOCKED';s.blocks[5].status='BLOCKED'
  const first=layout(s,'2026-11-30',0,false)[0]
  assert.ok(first.groupBlocked && first.groupLocked)
  const colors=calendarColors(s)
  s.items.unshift(newItem('a','a','FIXED',s.preferences))
  s.items[2].status='CANCELLED'
  for(const i of s.items.filter(i=>colors.has(i.id)))assert.equal(colors.get(i.id),calendarColors(s).get(i.id))
})
test('past day retains completed blocks without making them pending or visible as active today',()=>{
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  const i=newItem('f','合成会议','FIXED',s.preferences)
  s.items.push(i);s.blocks.push(newBlock('a',i,now-MINUTE,now+30*MINUTE))
  finish(state,action('f'),i.id,null)
  assert.equal(dayView(state,now,'').blocks.length,0)
  const past=dayView(state,now+DAY,'2026-11-30')
  assert.equal(past.blocks.length,1)
  assert.equal(past.pending,0)
  assert.equal(past.done,1)
})
test('manual academic facts bind only the preview; deleting a row does not highlight other rows',()=>{
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  for(const id of ['x','xx']){
    const i=newItem(id,id,'COURSE',s.preferences)
    i.pendingCourses=[{id:id+'r',semesterId:null,weekday:2,startPeriod:1,endPeriod:1,weeks:[1],teacher:null,
      parity:null,location:null}]
    s.items.push(i)
  }
  const d=partialDraft(state,s.items,'preview')
  const v=copy(d)
  drop(v,'x')
  assert.deepEqual(changedTargets(d,v),[])
  setDraftCalendar(v,calendarInput('term','秋季','2026-11-30','','08:00-08:45',s.preferences.timezone))
  assert.equal(draftRules(v,'xx').length,0)
  setDraftCalendar(v,calendarInput('term','秋季','2026-11-30','16','08:00-08:45',s.preferences.timezone))
  assert.deepEqual(changedTargets(d,v),['xx'])
  assert.equal(draftRules(v,'xx')[0].id,'xxr')
  assert.equal(overlay(state,v,now).schedule.courseRules.length,1)
  assert.equal(s.semesters.length,0)
  assert.equal(s.courseRules.length,0)
})

import {compactRules,preferenceChanges} from '../../frontend/entry/src/main/ets/domain/Settings.ts'
test('preference preview lists actual deltas and separates one day from repeating rules',()=>{
  const old=emptyState(now).schedule.preferences
  const next=copy(old)
  assert.deepEqual(preferenceChanges(old,next),[])
  const rule={...next.rules[0],weekday:null,localDate:'2026-12-14',kind:'PROTECTED',startMinute:1140,endMinute:1260,reason:'休息'}
  next.rules.push(rule)
  next.preferredSessionMinutes=45
  assert.match(compactRules(old.rules)[0].summary,/长期/)
  const lines=preferenceChanges(old,next)
  assert.equal(lines.length,2)
  assert.match(lines[0],/仅 2026-12-14.*19:00.*21:00/)
  assert.match(lines[1],/45 分钟/)
  assert.match(preferenceChanges(next,old)[0],/移除/)
})

import {followToday} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {validImageUri} from '../../frontend/entry/src/main/ets/domain/Share.ts'
import {taskList,taskSection} from '../../frontend/entry/src/main/ets/domain/Views.ts'
import {departures,includeDeparting} from '../../frontend/entry/src/main/ets/domain/Transitions.ts'

test('follow midnight only for today and retain explicitly selected days',()=>{
  const a='2026-12-31',b='2027-01-01'
  assert.equal(followToday(a,a,b),b)
  assert.equal(followToday('',a,b),'')
  assert.equal(followToday('2026-12-23',a,b),'2026-12-23')
  assert.equal(followToday(b,b,a),a)
})
test('image shares accept hyphenated file authorities and reject traversal or remote paths',()=>{
  assert.equal(validImageUri('file://com.test-photos.media/Photo/0001.jpg'),true)
  for(const uri of ['file:///etc/path','https://example.com/p.png','file://media/../1','file://media/%2e%2e/s','file://media/a%2fb','file://media/'])
    assert.equal(validImageUri(uri),false,uri)
})
test('task sections and completion animation use identical course and search filters',()=>{
  const state=emptyState(now,'Asia/Shanghai'), s=state.schedule
  const course=newItem('course','课程','COURSE',s.preferences)
  const a=newItem('a','甲任务','FLEXIBLE',s.preferences),b=newItem('b','乙任务','FLEXIBLE',s.preferences)
  const c=newItem('c','丙任务','FLEXIBLE',s.preferences)
  for(const i of [a,b,c])i.estimatedMinutes=i.remainingMinutes=30
  b.relatedCourseId=c.relatedCourseId=course.id
  s.items.push(course,a,b,c)
  s.blocks.push(newBlock('b1',b,now+60*MINUTE,now+90*MINUTE))
  const rows=taskList(state,now,0,'任务','course')
  assert.deepEqual(rows.map(r=>r.item.id),['c','b'])
  assert.deepEqual(rows.map((r,j)=>taskSection(rows,j)),['需要关注','其他事项'])
  const next=copy(state)
  finish(next,action('finish',0,'COMPLETE'),'b')
  const out=departures(state,next,new Set(['b']),'',[],rows)
  assert.equal(out[0].tasks[0].position,1)
  assert.deepEqual(includeDeparting(taskList(next,now,0,'任务','course'),out[0].tasks,r=>r.item.id).map(r=>r.item.id),['c','b'])
  assert.equal(taskSection(taskList(next,now,2,'','course'),0),'')
  assert.deepEqual(taskList(next,now,0,'乙','course'),[])
})

test('highlight ignores JSON field order and equivalent timezone offsets, tracks only moved block owner',()=>{
  const state=emptyState(now),s=state.schedule
  const i=newItem('one','甲','FLEXIBLE',s.preferences), j=newItem('two','乙','FLEXIBLE',s.preferences)
  i.deadlineAt='2026-11-30T12:00:00+08:00'
  s.items.push(i,j)
  const block=newBlock('move',j,now+60*MINUTE,now+90*MINUTE)
  const d=partialDraft(state,s.items,'d')
  const next=copy(d)
  next.operations[0].value=Object.fromEntries(Object.entries(i).reverse())
  next.operations[0].value.deadlineAt='2026-11-30T04:00:00.000Z'
  assert.deepEqual(changedTargets(d,next,[block]),[])
  next.plan={operations:[{op:'MOVE_BLOCK',blockId:'move',startAt:'2026-11-30T06:00Z',endAt:'2026-11-30T06:30Z'}]}
  assert.deepEqual(changedTargets(d,next,[block]),['two'])
})

import {previewCalendar,applyCalendar} from '../../frontend/entry/src/main/ets/domain/Pending.ts'
test('reused term anchor, correction of unused periods and safe rebinding of the same term only',()=>{
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  const current=calendarInput('fall','本学期','2026-11-30','16','20:55-21:40',s.preferences.timezone)
  s.semesters=[current]
  for(const id of ['same','unknown','target']){
    const i=newItem(id,id,'COURSE',s.preferences)
    i.pendingCourses=[{id:id+'-r',semesterId:id==='unknown'?null:'fall',weekday:2,startPeriod:1,endPeriod:2,
      weeks:[1,2],teacher:null,parity:null,location:null}]
    s.items.push(i)
  }
  const d=partialDraft(state,[s.items[2]],'one')
  assert.equal(previewCalendar(state,d).week1Monday,'2026-11-30')
  assert.equal(previewCalendar(state,d).periods[0].startMinute,1255)
  const next=calendarInput('fall','本学期','2026-11-30','16','08:00-08:45\n08:55-09:40',s.preferences.timezone)
  setDraftCalendar(d,next)
  const result=overlay(state,d,now)
  assert.deepEqual(result.schedule.courseRules.map(r=>r.itemId).sort(),['same','target'])
  assert.equal(s.courseRules.length,0)
  assert.equal(result.schedule.items[1].pendingCourses.length,1)
  assert.throws(()=>applyCalendar(result,{...d,calendar:current}),/已有课程/)
})

import {nearestSlot} from '../../frontend/entry/src/main/ets/domain/Views.ts'
test('short-card hit testing expands into blank space without stealing a neighbouring real hit',()=>{
  const rows=[{id:'a',left:44,top:200,width:40,height:17},{id:'b',left:44,top:221,width:40,height:17},
    {id:'c',left:86,top:200,width:40,height:80}]
  assert.equal(nearestSlot(rows,64,186),'a')
  assert.equal(nearestSlot(rows,64,220),'b')
  assert.equal(nearestSlot(rows,64,213),'a')
  assert.equal(nearestSlot(rows,86,215),'c')
  assert.equal(nearestSlot(rows,64,180),'')
  assert.equal(nearestSlot(rows,65,300),'')
})
