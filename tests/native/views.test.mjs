import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DB, start, action, now } from './db.mjs'
import { newItem,newBlock } from '../../frontend/entry/src/main/ets/domain/State.ts'
import { dayView,tasks,totals,layout,weekDates,parseTime } from '../../frontend/entry/src/main/ets/domain/Views.ts'
import { finish } from '../../frontend/entry/src/main/ets/domain/Lifecycle.ts'
import { MINUTE,DAY } from '../../frontend/entry/src/main/ets/domain/Time.ts'

test('same DB revision links today, tasks, week, profile and undo across midnight',async()=>{
  const db=new DB(),repo=await start(db)
  await repo.command(action('new'),state=>{
    const s=state.schedule
    for (const [id,from,to] of [['a',60,150],['b',120,170],['c',170,220]]) {
      const i=newItem(id,'合成安排 '+id,'FIXED',s.preferences)
      s.items.push(i)
      s.blocks.push(newBlock('slot-'+id,i,now+from*MINUTE,now+to*MINUTE))
    }
  })
  assert.equal(dayView(repo.state,now,'').pending,3)
  assert.equal(tasks(repo.state.schedule,now,0,'合成安排 a').length,1)
  const cells=layout(repo.state.schedule,'2026-11-30',0,false)
  assert.deepEqual(cells.map(c=>c.width),[2,2,1])
  assert.equal(weekDates('2026-11-30',1).length,7)
  await repo.command(action('finish',1,'FINISH'),(s,a)=>finish(s,a,'a',null))
  assert.equal(tasks(repo.state.schedule,now).length,2)
  assert.equal(layout(repo.state.schedule,'2026-11-30',0,false).length,2)
  assert.equal(totals(repo.state,now).today,1)
  assert.equal(dayView(repo.state,now,'').done,1)
  assert.equal(totals(repo.state,now+DAY).month,0)
  assert.equal(totals(repo.state,now+DAY).all,1)
  assert.equal(dayView(repo.state,now+DAY,'').blocks.length,0)
  await repo.undo(action('undo',2,'UNDO'),'finish')
  assert.equal(totals(repo.state,now).today,0)
  assert.equal(tasks(repo.state.schedule,now).length,3)
  assert.equal(parseTime('2026-11-30 08:00','Asia/Shanghai'),now)
  assert.throws(()=>parseTime('2026-02-30 08:00','Asia/Shanghai'))
})

test('timeline overlap groups are transitive and only genuinely available gaps are suggested',async()=>{
  const r=await start()
  await r.command(action('calendar'),state=>{
    const s=state.schedule
    for(const [id,a,z] of [['A',60,120],['B',110,150],['C',140,165],['D',225,240],['E',330,390]]) {
      const i=newItem(id,id,'FIXED',s.preferences)
      s.items.push(i)
      s.blocks.push(newBlock(id,i,now+a*MINUTE,now+z*MINUTE))
    }
  })
  const view=dayView(r.state,now,'')
  assert.equal(view.notes.length,2)
  assert.equal(view.notes[0].slot,'A')
  assert.match(view.notes[0].text,/3 项/)
  assert.equal(view.notes[1].slot,'D')
  assert.equal(view.notes[1].start,now+165*MINUTE)
  assert.equal(view.notes[1].end,now+225*MINUTE)
  r.state.schedule.dailyUsage=[{localDate:'2026-11-30',minutes:350}]
  assert.equal(dayView(r.state,now,'').notes.length,1)
})

test('calendar colors remain stable across weeks, distinct for six items and cancellation preserves the original hours',async()=>{
  const {calendarColors}=await import('../../frontend/entry/src/main/ets/domain/Views.ts')
  const {cancel,restoreCancelled}=await import('../../frontend/entry/src/main/ets/domain/Lifecycle.ts')
  const r=await start()
  await r.command(action('many'),state=>{
    const s=state.schedule
    for (let j=0;j<6;j++) {
      const i=newItem('item'+j,'测试会议'+j,'FIXED',s.preferences)
      s.items.push(i)
      s.blocks.push(newBlock('b'+j,i,now-30*MINUTE,now+30*MINUTE))
    }
  })
  const s=r.state.schedule
  const colors=calendarColors(s)
  assert.equal(new Set(colors.values()).size,6)
  assert.deepEqual(calendarColors({...s,items:s.items.slice().reverse()}),colors)
  await r.command(action('cancel',1,'CANCEL'),st=>cancel(st,'item0',now))
  assert.equal(tasks(r.state.schedule,now).length,5)
  await r.command(action('restoreCancelled',2,'RESTORE_CANCELLED'),st=>restoreCancelled(st,'item0'))
  assert.equal(tasks(r.state.schedule,now).length,6)
  assert.equal(Date.parse(r.state.schedule.blocks[0].endAt),now+30*MINUTE)
})

test('large task and reminder projections retain stable identities after filtering and reopen',async()=>{
  const {inbox}=await import('../../frontend/entry/src/main/ets/domain/Inbox.ts')
  const db=new DB()
  const r=await start(db)
  await r.command(action('large'),state=>{
    const s=state.schedule
    for(let j=0;j<500;j++){
      const i=newItem('generated-'+j,'合成记录'+String(j).padStart(3,'0'),'FIXED',s.preferences)
      const start=now+120*MINUTE+j*45*MINUTE
      s.items.push(i)
      s.blocks.push(newBlock('b-'+j,i,start,start+30*MINUTE))
    }
  })
  const next=await start(db)
  const all=tasks(next.state.schedule,now)
  assert.equal(all.length,500)
  assert.equal(new Set(all.map(r=>r.item.id)).size,500)
  assert.equal(tasks(next.state.schedule,now,0,'记录486')[0].item.id,'generated-486')
  const notices=inbox(next.state,[],[],now)
  assert.equal(notices.length,500)
  assert.equal(notices.find(x=>x.target==='generated-486').slot,'b-486')
  assert.equal(next.state.reminders.length,500)
})
