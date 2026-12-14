import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,now,action} from './db.mjs'
import {newItem,newBlock} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {MINUTE,DAY,iso} from '../../frontend/entry/src/main/ets/domain/Time.ts'
import {inbox} from '../../frontend/entry/src/main/ets/domain/Inbox.ts'
import {synchronize,applyAcknowledgements} from '../../frontend/entry/src/main/ets/domain/Reconcile.ts'

for(const limit of [0,3,30,50])test('urgent reminder takes precedence in a rolling system window, capacity '+limit,async()=>{
  const live=new Map()
  let count=0
  const port={enabled:async()=>true,active:async()=>Array.from(live,([handle,tag])=>({handle,tag})),
    add:async(r,tag)=>{
      if(live.size>=limit)throw Object.assign(new Error('quota'),{code:1700002})
      live.set(++count,tag)
      return count
    },remove:async h=>{live.delete(h)}}
  const row=n=>({key:'k'+n,id:'r'+n,desired:'SCHEDULED',actual:'PENDING',systemId:null,
    at:now+n*MINUTE,revision:1})
  const rows=Array.from({length:48},(_,i)=>row(50-i))
  const sync=async time=>{
    const ack=await synchronize(rows,port,time)
    assert.equal(ack.length,rows.length)
    assert.ok(!ack.some(a=>a.actual==='FAILED'))
    applyAcknowledgements(rows,ack)
    const expected=rows.filter(r=>r.at>time).sort((a,b)=>a.at-b.at).slice(0,Math.min(limit,30)).map(r=>r.key)
    assert.deepEqual(rows.filter(r=>r.actual==='SCHEDULED').sort((a,b)=>a.at-b.at).map(r=>r.key),expected)
    assert.equal(live.size,expected.length)
  }
  await sync(now)
  rows.push(row(1))
  await sync(now)
  await sync(now+4*MINUTE)
  const prior=count
  await sync(now+4*MINUTE)
  assert.equal(count,prior)
})

test('moved course uses actual room, readable history lasts two days even after SQL restart',async()=>{
  const db=new DB(),r=await start(db)
  await r.command(action('course'),state=>{
    const s=state.schedule
    const i=newItem('c','课程','COURSE',s.preferences)
    i.location='旧教室'
    s.items.push(i)
    s.semesters.push({id:'t',name:'秋季',week1Monday:'2026-11-30',weekCount:2,
      timezone:'Asia/Shanghai',periods:[{periodNo:1,startMinute:540,endMinute:585}]})
    s.courseRules.push({id:'r',itemId:'c',semesterId:'t',weekday:1,startPeriod:1,endPeriod:1,
      weeks:[1,2],location:'A101',teacher:null,revision:1})
    s.courseExceptions.push({id:'m',ruleId:'r',originalLocalDate:'2026-11-30',action:'MOVE',
      startAt:iso(now+2*60*MINUTE),endAt:iso(now+3*60*MINUTE),location:'B302',revision:1})
  })
  const rows=r.state.reminders
  assert.match(rows[0].message,/B302/)
  assert.match(rows[1].message,/A101/)
  const later=now+4*60*MINUTE
  await r.refreshReminders(later)
  const fresh=await start(db)
  const historical=()=>inbox(fresh.state,[],[],later).filter(n=>n.at<later)
  assert.equal(historical().length,1)
  assert.match(historical()[0].detail,/B302/)
  assert.equal(inbox(fresh.state,[],[],later+2*DAY).filter(n=>n.at<later).length,0)
})
test('cancelling before the trigger does not create fake history or revive a cancelled reminder',async()=>{
  const r=await start()
  await r.command(action('f'),({schedule:s})=>{
    const i=newItem('i','班会','FIXED',s.preferences)
    s.items.push(i)
    s.blocks.push(newBlock('b',i,now+120*MINUTE,now+150*MINUTE))
  })
  await r.command(action('muted',1),s=>{s.schedule.items[0].reminderMinutes=-1})
  await r.refreshReminders(now+180*MINUTE)
  assert.equal(inbox(r.state,[],[],now+180*MINUTE).length,0)
})
