import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,action,now,start} from './db.mjs'
import {newItem,newBlock,emptyState,copy} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {planDays,scheduledMinutes,pendingWork,dependencyText,blockInfo,planningReason} from '../../frontend/entry/src/main/ets/domain/PlanView.ts'
import {changeCard,lastAdjustment} from '../../frontend/entry/src/main/ets/domain/ChangeView.ts'
import {delta} from '../../frontend/entry/src/main/ets/domain/Changes.ts'
import {previewRequest,confirmDraft} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {workingDraft,recall,remember} from '../../frontend/entry/src/main/ets/domain/Dialogue.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import {MINUTE,DAY,iso} from '../../frontend/entry/src/main/ets/domain/Time.ts'

function task(s,id,work=60) {
  const i=newItem(id,'事项'+id,'FLEXIBLE',s.preferences)
  i.estimatedMinutes=i.remainingMinutes=work
  s.items.push(i)
  return i
}
function step(i,id,title){
  return {id,itemId:i.id,title,status:'PENDING',description:'',deadlineAt:null,
    sessionPolicy:i.sessionPolicy,estimatedMinutes:30,remainingMinutes:30,revision:1}
}

test('scoped summary uses live per-step deficits, date groups, and only attributable plan advice',()=>{
  const state=emptyState(now,'Asia/Shanghai'),s=state.schedule
  const i=task(s,'a'),other=task(s,'b',90)
  i.kind='PROJECT'
  s.steps.push(step(i,'a1','搜集'),step(i,'a2','校对'))
  s.dependencies.push({predecessorId:'a1',successorId:'a2'})
  const a=newBlock('1',i,now+60*MINUTE,now+90*MINUTE,'a1')
  const b=newBlock('2',other,now+100*MINUTE,now+130*MINUTE)
  const c=newBlock('3',i,now+DAY+60*MINUTE,now+DAY+75*MINUTE,'a2')
  s.blocks.push(a,b,c)
  state.lastPlan={replanMode:'ASSISTED',operations:[{op:'CREATE_BLOCK',block:b}],
    unscheduled:[{itemId:'b',stepId:null,remainingMinutes:60,reason:'NO_WINDOW'},
                 {itemId:'a',stepId:'a2',remainingMinutes:45,reason:'DAILY_LIMIT'}]}
  const days=planDays(s,now,now+2*DAY,'a')
  assert.deepEqual(days.map(x=>x.date),['2026-11-30','2026-12-01'])
  assert.deepEqual(days.flatMap(d=>d.blocks.map(b=>b.id)),['1','3'])
  assert.equal(scheduledMinutes(days,now,now+2*DAY),45)
  assert.deepEqual(pendingWork(state,now,'a'),[{itemId:'a',stepId:'a2',remainingMinutes:15,reason:'PENDING'}])
  assert.equal(pendingWork(state,now).length,2)
  assert.equal(dependencyText(s,'a2'),'先完成 搜集')
  assert.match(blockInfo(s,c),/09:00.*09:15.*搜集/)
  const reason=planningReason(state,i,now)
  assert.match(reason,/前置.*2 个时段.*15分钟/)
  assert.doesNotMatch(reason,/AI 参与|每日任务上限/)
  assert.match(planningReason(state,other,now),/AI 参与.*连续空档/)
  c.status='BLOCKED'
  assert.equal(pendingWork(state,now,'a')[0].reason,'LOCK_CONFLICT')
  assert.equal(scheduledMinutes(days,now,now+2*DAY),30)
})

test('single task preview, approval and SQL restart preserve unrelated plans, missed counts and conversations',async()=>{
  const db=new DB(), repo=await start(db,repairAfterCommand)
  await repo.command(action('initial'),state=>{
    const s=state.schedule
    task(s,'a')
    const other=task(s,'b',45)
    s.blocks.push(newBlock('keep',other,now+120*MINUTE,now+165*MINUTE))
    state.missed={a:2,b:2}
    remember(state,'plan',[{user:'全局测试',assistant:'全局答复'}])
  })
  const keep=copy(repo.state.schedule.blocks[0])
  const d=workingDraft(repo.state,repo.state.schedule.items.slice(0,1),'d',true,[],'a')
  assert.deepEqual(d.conversation,[])
  const request=previewRequest(repo.state,d,now,'specific')
  assert.deepEqual(request.affectedItemIds,['a'])
  d.plan=offline(request)
  assert.ok(d.plan.operations.length && d.plan.operations.every(o=>o.block?.itemId==='a'))
  d.conversation=[{user:'只调甲',assistant:'第一项'}]
  const record={id:'one',createdAt:now,updatedAt:now,version:1,manualPlan:true,status:'READY',text:'',images:[],hash:'',referenceAt:null,draft:d,previous:null}
  await repo.saveDraft(record,0)
  await repo.command({...action('accept',1,'MANUAL_PLAN'),draftId:'one',draftVersion:1},(state,a)=>confirmDraft(state,a,record))
  const reboot=await start(db)
  assert.deepEqual(reboot.state.schedule.blocks.find(b=>b.id==='keep'),keep)
  assert.deepEqual(reboot.state.missed,{b:2})
  assert.equal(recall(reboot.state,'plan')[0].user,'全局测试')
  assert.equal(recall(reboot.state,'item:a')[0].user,'只调甲')
  const card=lastAdjustment(await reboot.changes(),reboot.state.schedule,'a')
  assert.ok(card.canUndo && !card.multiple && card.lines.length===1)
  await reboot.undo(action('undo',2,'UNDO'),'accept')
  assert.deepEqual(reboot.state.schedule.blocks.find(b=>b.id==='keep'),keep)
  assert.ok(!reboot.state.schedule.blocks.some(b=>b.itemId==='a' && b.status==='ACTIVE'))
  assert.equal(lastAdjustment(await reboot.changes(),reboot.state.schedule,'a'),undefined)
  assert.equal(reboot.state.lastPlan,null)
  assert.equal((await start(db)).state.lastPlan,null)
})

test('change history stores both endpoints, distinguishes insert and update, survives restart and undo',async()=>{
  const db=new DB(),repo=await start(db)
  await repo.command(action('create'),state=>{
    const s=state.schedule,i=newItem('meeting','讨论','FIXED',s.preferences)
    s.items.push(i)
    s.blocks.push(newBlock('duration',i,now+60*MINUTE,now+90*MINUTE))
  })
  await repo.command(action('edit',1,'EDIT'),state=>{
    const s=state.schedule
    s.items[0].title='讨论会'
    s.blocks[0].endAt=iso(now+120*MINUTE)
  })
  const fresh=await start(db)
  const changes=await fresh.changes()
  const cards=changes.map(c=>changeCard(c,fresh.state.schedule))
  assert.match(cards[1].lines[0].label,/新增 · 讨论/)
  assert.match(cards[0].lines[0].label,/更新 · 讨论 → 讨论会/)
  assert.match(cards[0].lines[1].label,/2026-11-30 09:00–09:30 → 09:00–10:00/)
  assert.equal(lastAdjustment(changes,fresh.state.schedule,'absent'),undefined)
  await fresh.undo(action('undo',2,'UNDO'),'edit')
  assert.equal(fresh.state.schedule.blocks[0].endAt,iso(now+90*MINUTE))
  assert.equal(changeCard((await fresh.changes())[1],fresh.state.schedule).canUndo,false)
})

test('audit card describes changed steps, dependencies, courses, repeats and shortfalls using stable unique keys',()=>{
  const prior=emptyState(now),next=copy(prior),s=next.schedule
  const i=task(s,'a')
  s.steps.push(step(i,'a1','搜集'),step(i,'a2','校对'))
  s.dependencies.push({predecessorId:'a1',successorId:'a2'})
  s.items.push(newItem('b','课程甲','COURSE',s.preferences))
  s.courseRules.push({id:'r',itemId:'b',teacher:null,location:'D401',weekday:2,startPeriod:1,endPeriod:2,weeks:[1,2]})
  s.courseExceptions.push({id:'e',ruleId:'r',originalLocalDate:'2026-12-01',action:'CANCEL',location:null})
  s.revision++
  const a={...action('log',0,'IMPORT'),approvedDraft:{repeatedSource:true,draft:{ambiguities:[{field:'duplicate'}]}},
    plan:{explanation:'已检查前置',warnings:[],unscheduled:[{itemId:'a',stepId:'a2',remainingMinutes:30,reason:'DEPENDENCY'}]}}
  const record={id:'log',type:'IMPORT',before:JSON.stringify(delta(prior,next,a)),after:JSON.stringify(delta(next,prior,a))}
  const card=changeCard(record,s)
  assert.equal(new Set(card.lines.map(l=>l.key)).size,card.lines.length)
  assert.ok(card.multiple && card.canUndo)
  const text=card.lines.map(r=>r.label).join(' ')
  for(const expr of [/新增步骤/,/搜集 → 校对/,/D401/,/停课/,/前置步骤还无法完整安排/])assert.match(text,expr)
  assert.match(card.notes.join(' '),/重复.*相似.*已检查前置/)
  const single=changeCard(record,s,'b')
  assert.ok(single.multiple && single.lines.every(r=>r.itemId==='b') && !single.notes.length)
  assert.ok(lastAdjustment([record],s,'b').lines.every(l=>l.timing))
})

import {inbox} from '../../frontend/entry/src/main/ets/domain/Inbox.ts'
test('inbox reconciles live deficits after manual placement and omits stale alerts after undo',()=>{
  const state=emptyState(now),s=state.schedule
  const i=task(s,'todo')
  state.lastPlan={requestId:'last',baseRevision:2,operations:[],unscheduled:[{itemId:i.id,stepId:null,reason:'NO_WINDOW',remainingMinutes:60}]}
  const notices=()=>inbox(state,[],[],now).filter(r=>r.dest==='plan')
  assert.match(notices()[0].detail,/60 分钟/)
  s.blocks.push(newBlock('slot',i,now+90*MINUTE,now+120*MINUTE))
  assert.match(notices()[0].detail,/30 分钟/)
  s.blocks[0].endAt=iso(now+150*MINUTE)
  assert.equal(notices().length,0)
})

import {moveSlot} from '../../frontend/entry/src/main/ets/domain/CalendarActions.ts'
import {layout} from '../../frontend/entry/src/main/ets/domain/Views.ts'
test('edge dragging retains the block id and updates geometry, details and undo on the same date',async()=>{
  const repo=await start(new DB(),repairAfterCommand)
  await repo.command(action('setup'),state=>{
    const s=state.schedule
    const i=newItem('talk','研讨会','FIXED',s.preferences)
    s.items.push(i)
    s.blocks.push(newBlock('b1',i,now+150*MINUTE,now+210*MINUTE))
  })
  const current=()=>layout(repo.state.schedule,'2026-11-30',0,false)[0]
  const before=current()
  const moved={...action('resize',1,'MOVE'),target:'b1'}
  await repo.command(moved,(state,a)=>moveSlot(state,a,'b1',now+150*MINUTE,now+150*MINUTE,now+240*MINUTE,'copy'))
  const after=current()
  assert.equal(before.id,after.id)
  assert.equal(before.start,after.start)
  assert.equal(after.end-before.end,30)
  assert.match(blockInfo(repo.state.schedule,after.block),/10:30.*12:00/)
  assert.match(lastAdjustment(await repo.changes(),repo.state.schedule).lines[0].label,/10:30–11:30 → 10:30–12:00/)
  await repo.undo(action('revert',2,'UNDO'),'resize')
  assert.equal(current().id,before.id)
  assert.equal(current().end,before.end)
})
