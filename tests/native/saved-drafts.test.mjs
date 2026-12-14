import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,action,now} from './db.mjs'
import {revisedInput,priorPreview,savedRows,stepTimes,nonempty,fingerprint,unusedImages,detailFor,titleFor} from '../../frontend/entry/src/main/ets/domain/SavedDrafts.ts'
import {workingDraft,recall,remember} from '../../frontend/entry/src/main/ets/domain/Dialogue.ts'
import {drop,draftItems,draftSteps,previewRows,previewRequest,confirmDraft,overlay} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {newItem,newBlock,copy,emptyState} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {autoSteps,addBreakdown} from '../../frontend/entry/src/main/ets/domain/AutoSteps.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import {textDraft} from '../../frontend/entry/src/main/ets/domain/Pending.ts'
import {pack} from '../../frontend/entry/src/main/ets/domain/Backup.ts'
import {MINUTE,ms} from '../../frontend/entry/src/main/ets/domain/Time.ts'

function blank(id,t=now) {
  return {id,createdAt:t,updatedAt:t,version:0,status:'PENDING',text:'',images:[],hash:'',referenceAt:null,draft:null,previous:null}
}

function proposal(state,id,title) {
  const d=textDraft(state,title,id+'-remote',id+'-item')
  d.conversation=[{user:title,assistant:'已生成'+title}]
  const r={...blank(id),draft:d,text:title,version:1,status:'READY',hash:id+'-hash',images:[id+'.jpg']}
  r.lastInput={text:r.text,images:r.images.slice(),hash:r.hash,referenceAt:null}
  return r
}

test('two staged drafts survive a restart in reverse order with exact source, edit, conversation and undo intact',async()=>{
  const db=new DB(),repo=await start(db)
  const alpha=proposal(repo.state,'a','图书应用开发')
  alpha.previous=copy(alpha.draft)
  alpha.pendingInstruction='刚才那个步骤加十分钟'
  alpha.referenceAt=alpha.lastInput.referenceAt=now-60000
  alpha.referenceText='2026-11-30 08:59'
  alpha.draft.operations[0].value.title='改名后的图书应用'
  const beta=proposal(repo.state,'b','迎新会')
  beta.updatedAt+=5
  beta.draft.operations[0].value.location='北门'
  await repo.saveDraft(alpha,0)
  await repo.saveDraft(beta,0)
  const reboot=await start(db)
  assert.deepEqual((await reboot.drafts()).map(titleFor),['迎新会','改名后的图书应用'])
  for(const d of [alpha,beta,alpha,beta])assert.deepEqual(await reboot.getDraft(d.id),d)
  assert.ok(detailFor(alpha).includes('1 轮对话'))
  assert.equal(fingerprint(alpha),fingerprint({...alpha,version:42,updatedAt:now+60}))
  assert.equal((await reboot.getDraft('a')).referenceText,'2026-11-30 08:59')
  const b=await reboot.getDraft('b')
  assert.equal(b.referenceText,undefined)
  assert.equal(b.referenceAt,null)
  b.status='CANCELLED';b.version++
  await reboot.saveDraft(b,1)
  assert.equal((await reboot.drafts()).length,1)
  assert.equal(await reboot.getDraft('b'),undefined)
  assert.deepEqual(await reboot.getDraft('a'),alpha)
  assert.equal(reboot.state.schedule.items.length,0)
})

test('edits to a ready source fork, older pending records preserve fresh input, shared images outlive either record',async()=>{
  const r=await start()
  const a=proposal(r.state,'a','第一条')
  const b=revisedInput(a,blank('b'),'第二条',a.images,null)
  assert.equal(b.id,'b')
  assert.equal(b.draft,null)
  assert.equal(b.version,0)
  assert.equal(a.draft.operations[0].value.title,'第一条')
  assert.deepEqual(unusedImages(r.state,[b],a),[])
  assert.equal(nonempty(blank('empty')),false)
  const before={...a,status:'PENDING',text:'重新编辑的文字',images:['b.jpg'],hash:''}
  const back=priorPreview(before,blank('new'))
  assert.equal(back.id,'new')
  assert.equal(back.text,'第一条')
  assert.equal(before.text,'重新编辑的文字')
  assert.equal(back.images[0],'a.jpg')
  assert.deepEqual(unusedImages(r.state,[back],before),['b.jpg'])
  assert.equal(revisedInput(b,blank('c'),'其它',[],null).id,'b')
  await r.saveDraft({...blank('err'),version:1},0)
  assert.equal((await r.drafts()).length,0)
})

test('a legacy record with a newer source never opens an unrelated ready result',async()=>{
  const db=new DB(),repo=await start(db)
  const legacy=proposal(repo.state,'source','上次识别')
  legacy.text='另一次待办'
  legacy.images=['later.jpg']
  await repo.saveDraft(legacy,0)
  const r=await start(db)
  const current=await r.getDraft('source')
  assert.equal(current.status,'PENDING')
  assert.equal(titleFor((await r.drafts())[0]),'另一次待办')
  const old=priorPreview(current,blank('fork'))
  assert.equal(old.text,'上次识别')
  assert.equal(old.id,'fork')
  assert.equal((await r.getDraft('source')).text,'另一次待办')
  assert.deepEqual(old.images,['source.jpg'])
})

test('saved preview preserves moves, cancellations and original names after calendar changes',async()=>{
  const db=new DB(),repo=await start(db)
  const i=newItem('t','暂存时的标题','PROJECT',repo.state.schedule.preferences)
  i.estimatedMinutes=i.remainingMinutes=60
  const b=newBlock('b',i,now+90*MINUTE,now+150*MINUTE)
  await repo.command(action('create'),s=>{s.schedule.items.push(i);s.schedule.blocks.push(b)})
  const record=proposal(repo.state,'p','次日汇报')
  const moved=newBlock('b',i,now+180*MINUTE,now+240*MINUTE)
  record.draft.plan={operations:[{op:'MOVE_BLOCK',blockId:b.id,startAt:moved.startAt,endAt:moved.endAt}]}
  record.previewRows=previewRows(repo.state,record.draft)
  await repo.saveDraft(record,0)
  const reopened=await start(db)
  const next=copy(reopened.state)
  next.schedule.items[0].title='后来改的标题'
  next.schedule.blocks=[]
  const read=await reopened.getDraft(record.id)
  assert.equal(previewRows(next,read.draft).length,0)
  const [row]=savedRows(next,read)
  assert.equal(row.label,'暂存时的标题')
  assert.equal(row.prior,b.startAt)
  assert.equal(row.startAt,moved.startAt)
  assert.equal(row.endAt,moved.endAt)
  assert.equal(fingerprint(read),fingerprint(record))
})

function steps(i) {
  return {steps:['设计','实现','联调'].map((title,j)=>({title,itemId:i.id,id:i.id+'-'+j,revision:1,
      status:'PENDING',estimatedMinutes:30,remainingMinutes:30,description:'',sessionPolicy:i.sessionPolicy,deadlineAt:null})),
    dependencies:[0,1].map(j=>({predecessorId:i.id+'-'+j,successorId:i.id+'-'+(j+1)})),warnings:[]}
}

test('whole-plan splitting schedules each step, preserves existing manual work and saved order through SQL/undo',async()=>{
  const db=new DB(),repo=await start(db,repairAfterCommand)
  const item=newItem('dev','开发应用','FLEXIBLE',repo.state.schedule.preferences)
  item.estimatedMinutes=item.remainingMinutes=90
  const original=newBlock('prior',item,now+120*MINUTE,now+210*MINUTE)
  await repo.command(action('initial'),s=>{s.schedule.items.push(item);s.schedule.blocks.push(original)})
  const d=workingDraft(repo.state,repo.state.schedule.items,'d',true)
  assert.equal(await autoSteps(repo.state.schedule,d,async i=>steps(i),now),3)
  assert.equal(await autoSteps(repo.state.schedule,d,async()=>{throw Error('must not be called')},now),0)
  assert.equal(repo.state.schedule.steps.length,0)
  assert.equal(overlay(repo.state,d,now).schedule.blocks[0].status,'INVALIDATED')
  const req=previewRequest(repo.state,d,now,'p')
  const result=offline(req)
  assert.equal(result.operations.length,3)
  assert.deepEqual(result.operations.map(o=>o.block.stepId),['dev-0','dev-1','dev-2'])
  assert.ok(result.operations.every((o,j,a)=>!j||ms(o.block.startAt)>=ms(a[j-1].block.endAt)+10*MINUTE))
  d.plan=result
  const rows=previewRows(repo.state,d)
  const summary=stepTimes([...rows,rows[0],{...rows[0],startAt:''}],'Asia/Shanghai')
  assert.equal(summary.size,3)
  assert.match(summary.get('dev-0'),/共 2 段/)
  assert.match(summary.get('dev-1'),/建议/)
  d.conversation=[{user:'我的测试会话',assistant:'已拆分'}]
  const rec={...blank('local'),manualPlan:true,version:1,status:'READY',draft:d}
  await repo.saveDraft(rec,0)
  await repo.command({...action('accept',1,'MANUAL_PLAN'),draftId:rec.id,draftVersion:1},(s,a)=>confirmDraft(s,a,rec))
  const reboot=await start(db)
  assert.equal(reboot.state.schedule.blocks.filter(b=>b.status==='ACTIVE').length,3)
  assert.equal(reboot.state.schedule.steps.length,3)
  assert.equal(reboot.state.sources.length,0)
  assert.equal(recall(reboot.state,'plan')[0].user,'我的测试会话')
  assert.ok(!pack(reboot.state,now).includes('我的测试会话'))
  assert.equal(recall(reboot.state,'item:dev').length,0)
  const revised=workingDraft(reboot.state,reboot.state.schedule.items,'rearranged')
  const moved=revised.operations.pop()
  revised.operations.splice(1,0,moved)
  revised.plan=offline(previewRequest(reboot.state,revised,now,'p2'))
  const next={...blank('change'),supplement:true,version:1,status:'READY',draft:revised}
  await reboot.saveDraft(next,0)
  await reboot.command({...action('adjust',2,'IMPORT'),draftId:next.id,draftVersion:1},(s,a)=>confirmDraft(s,a,next))
  const reopened=await start(db)
  assert.deepEqual(reopened.state.schedule.steps.map(x=>x.title),['联调','设计','实现'])
  await reopened.undo(action('undo-order',3,'UNDO'),'adjust')
  assert.deepEqual((await start(db)).state.schedule.steps.map(x=>x.title),['设计','实现','联调'])
})

test('auto breakdown skips held appointments, rejects cycles and does not lose work on provider errors',async()=>{
  const s=emptyState(now,'Asia/Shanghai')
  const i=newItem('a','A','PROJECT',s.schedule.preferences)
  i.estimatedMinutes=i.remainingMinutes=90
  s.schedule.items.push(i)
  const d=workingDraft(s,[i],'d',true)
  const r=steps(i)
  r.dependencies.push({predecessorId:'a-2',successorId:'a-0'})
  assert.throws(()=>addBreakdown(s.schedule,d,draftItems(d)[0],r,now),/循环/)
  assert.equal(draftSteps(d,i.id).length,0)
  assert.equal(await autoSteps(s.schedule,d,async()=>{throw Error('offline')},now),0)
  assert.match(d.notices[0],/已保留整项任务/)
  const held=newBlock('x',i,now+120*MINUTE,now+210*MINUTE)
  held.mobility='LOCKED'
  s.schedule.blocks.push(held)
  let calls=0
  await autoSteps(s.schedule,d,async()=>{calls++;return steps(i)},now)
  assert.equal(calls,0)
  for(let j=0;j<20;j++)remember(s,'item:a',recall(s,'item:a').concat([{user:'第'+j,assistant:'OK'}]))
  assert.equal(recall(s,'item:a').length,12)
  assert.equal(recall(s,'item:a')[0].user,'第8')
  remember(s,'item:a',[])
  assert.equal(recall(s,'item:a').length,0)
})

test('automatic breakdown preserves existing progress even with no remaining active steps',async()=>{
  const state=emptyState(now,'Asia/Shanghai')
  const item=newItem('keep','已有进度','PROJECT',state.schedule.preferences)
  item.estimatedMinutes=90
  item.remainingMinutes=50
  state.schedule.items.push(item)
  let calls=0
  const split=async i=>{calls++;return steps(i)}
  for(const status of ['PENDING','IN_PROGRESS']) {
    item.status=status
    const d=workingDraft(state,[item],'d',true)
    assert.equal(await autoSteps(state.schedule,d,split,now),0)
    assert.equal(draftItems(d)[0].remainingMinutes,50)
  }
  item.status='PENDING'
  item.remainingMinutes=90
  state.schedule.steps.push({...steps(item).steps[0],status:'COMPLETED'})
  const d=workingDraft(state,[item],'d',true)
  assert.equal(await autoSteps(state.schedule,d,split,now),0)
  assert.equal(calls,0)
})

test('removing an edited item from a preview discards its pending step deletion only',()=>{
  const state=emptyState(now,'Asia/Shanghai')
  const items=['a','b'].map(id=>newItem(id,id,'PROJECT',state.schedule.preferences))
  state.schedule.items=items
  const s=state.schedule
  s.steps=items.flatMap(i=>steps(i).steps)
  const d=workingDraft(state,items,'d')
  d.operations=d.operations.filter(o=>o.op!=='UPSERT_STEP'||!o.value.id.endsWith('-0'))
  for(const i of items)d.operations.push({op:'DELETE_OBJECT',targetType:'STEP',targetId:i.id+'-0',expectedRevision:1})
  drop(d,'a',s.steps)
  assert.deepEqual(d.operations.filter(o=>o.op==='DELETE_OBJECT').map(o=>o.targetId),['b-0'])
  const result=overlay(state,d,now)
  assert.equal(result.schedule.steps.find(v=>v.id==='a-0').status,'PENDING')
  assert.equal(result.schedule.steps.find(v=>v.id==='b-0').status,'CANCELLED')
  assert.equal(s.steps.find(v=>v.id==='b-0').status,'PENDING')
})

test('initial setup is skippable and never reappears over previous work',async()=>{
  const {setupLimits,shouldWelcome}=await import('../../frontend/entry/src/main/ets/domain/Setup.ts')
  const db=new DB(),r=await start(db)
  assert.ok(shouldWelcome(r.state,[]))
  assert.equal(shouldWelcome(r.state,[proposal(r.state,'d','旧内容')]),false)
  await r.updateLocal(s=>{s.options.setupFinished=true},now)
  const reboot=await start(db)
  assert.equal(shouldWelcome(reboot.state,[]),false)
  assert.equal(reboot.state.schedule.revision,0)
  await reboot.command(action('config',0,'PREFERENCES'),s=>setupLimits(s,240,45,5))
  const p=(await start(db)).state.schedule.preferences
  assert.equal(p.maxDailyTaskMinutes,240)
  assert.equal(p.preferredSessionMinutes,45)
  assert.equal(p.breakMinutes,5)
  assert.equal(p.rules.length,21)
})

import {capturePreview,needsReviewFor} from '../../frontend/entry/src/main/ets/domain/SavedDrafts.ts'
test('single item draft keeps its own title and unchanged step times without claiming a change',async()=>{
  const db=new DB(),repo=await start(db)
  const i=newItem('report','数据结构实验报告','PROJECT',repo.state.schedule.preferences)
  i.estimatedMinutes=i.remainingMinutes=90
  const split=steps(i)
  await repo.command(action('init'),s=>{
    s.schedule.items.push(i)
    s.schedule.steps=split.steps
    s.schedule.dependencies=split.dependencies
    s.schedule.blocks=split.steps.map((x,j)=>newBlock('slot'+j,i,now+(60+60*j)*MINUTE,now+(90+60*j)*MINUTE,x.id))
  })
  const draft=workingDraft(repo.state,[i],'d',true,[],i.id)
  draft.plan={operations:[{op:'REMOVE_BLOCK',blockId:'slot2'}]}
  const rec={...blank('one'),manualPlan:true,draft,status:'READY',version:1}
  capturePreview(repo.state,rec,now)
  assert.equal(rec.previewRows.length,1)
  assert.equal(rec.retainedSteps.length,2)
  await repo.saveDraft(rec,0)
  await repo.command(action('other',1,'MOVE'),s=>{
    const b=s.schedule.blocks[1]
    b.startAt=new Date(now+260*MINUTE).toISOString()
    b.endAt=new Date(now+290*MINUTE).toISOString()
  })
  const read=await (await start(db)).getDraft('one')
  assert.equal(titleFor(read),'规划 · 数据结构实验报告')
  assert.ok(needsReviewFor(read))
  const labels=stepTimes(read.previewRows,'Asia/Shanghai',read.retainedSteps)
  assert.match(labels.get('report-1'),/保留.*10:00/)
  assert.ok(!labels.has('report-2'))
  assert.equal(needsReviewFor({...read,draft:{operations:[],plan:null}}),false)
})
