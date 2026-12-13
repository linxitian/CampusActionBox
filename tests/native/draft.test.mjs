import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DB,start,action,now} from './db.mjs'
import {snapshot,newItem,newBlock} from '../../frontend/entry/src/main/ets/domain/State.ts'
import {confirmDraft,overlay,previewRequest,drop,draftSteps,changeSlot} from '../../frontend/entry/src/main/ets/domain/Draft.ts'
import {editData,saveFields,setField,parseWeeks} from '../../frontend/entry/src/main/ets/domain/Editor.ts'
import {offline,repairAfterCommand} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
import {iso,MINUTE} from '../../frontend/entry/src/main/ets/domain/Time.ts'

function proposal(repo) {
  const i=newItem('t','合成任务','FLEXIBLE',repo.state.schedule.preferences)
  i.estimatedMinutes=i.remainingMinutes=60
  const draft={id:'remote',draftRevision:1,baseRevision:0,summary:'合成测试',dependencies:[],
    dependencyReplaceItemIds:[],operations:[{op:'UPSERT_ITEM',expectedRevision:null,value:i}],ambiguities:[],plan:null}
  const rec={id:'local',draft,version:1,hash:'test-hash',text:'文字',images:[],referenceAt:null,previous:null,
    status:'READY',createdAt:now,updatedAt:now}
  draft.plan=offline(previewRequest(repo.state,draft,now,'plan'))
  return rec
}

test('A01 A06 A11 isolated preview, manual field, stale edit, confirm once and compensate',async()=>{
  const db=new DB(),r=await start(db,repairAfterCommand)
  const rec=proposal(r)
  await r.saveDraft(rec,0)
  assert.equal(r.state.schedule.items.length,0)
  const edit=setField(editData(r.state,'t','','x',rec.draft),'title','人工修改')
  saveFields(r.state,edit,'a',now,rec.draft)
  rec.version++
  rec.draft.draftRevision++
  await r.saveDraft(rec,1)
  const cmd={...action('confirm',0,'IMPORT'),draftId:'local',draftVersion:1}
  await assert.rejects(r.command(cmd,(s,a)=>confirmDraft(s,a,rec)),/最新|更新/)
  assert.equal(r.state.reminders.length,0)
  cmd.draftVersion=2
  assert.equal(await r.command(cmd,(s,a)=>confirmDraft(s,a,rec)),true)
  assert.equal(await r.command(cmd,(s,a)=>confirmDraft(s,a,rec)),false)
  assert.equal(r.state.schedule.items[0].title,'人工修改')
  assert.equal(r.state.schedule.blocks.length,1)
  const reboot=await start(db)
  assert.deepEqual(await reboot.drafts(),[])
  assert.equal(reboot.state.sources.length,1)
  assert.equal(reboot.state.reminders.length,1)
  await reboot.undo(action('undo',1,'UNDO'),'confirm')
  assert.equal(snapshot(reboot.state,now).items.length,0)
  assert.equal(reboot.state.reminders[0].desired,'CANCELLED')
})
test('expired preview and failures do not advance revision or leave partial imports',async()=>{
  const db=new DB(),repo=await start(db)
  const rec=proposal(repo)
  await repo.saveDraft(rec,0)
  const cmd={...action('confirm',0,'IMPORT',now+3*60*MINUTE),draftId:'local',draftVersion:1}
  await assert.rejects(repo.command(cmd,(s,a)=>confirmDraft(s,a,rec)))
  assert.equal(repo.state.schedule.revision,0)
  assert.equal((await repo.drafts()).length,1)
  cmd.at=now
  db.fail='INSERT INTO plan_runs'
  await assert.rejects(repo.command(cmd,(s,a)=>confirmDraft(s,a,rec)),/fault/)
  assert.equal((await db.rows('SELECT COUNT(*) AS n FROM items'))[0].n,0)
  assert.equal((await repo.drafts()).length,1)
})
test('course and manual edits, step add, graph validation, partial preview selection',async()=>{
  const r=await start()
  const d=proposal(r).draft
  const field=editData(r.state,'t','addStep','step',d)
  field.title='拆解一'
  field.duration='40'
  saveFields(r.state,field,'x',now,d)
  const next=editData(r.state,'t','addStep','step2',d)
  next.title='拆解二'
  next.duration='20'
  next.predecessors=['step']
  saveFields(r.state,next,'y',now,d)
  assert.equal(draftSteps(d,'t').length,2)
  overlay(r.state,d,now)
  d.dependencies.push({predecessorId:'step2',successorId:'step'})
  assert.throws(()=>overlay(r.state,d,now),/循环/)
  drop(d,'t')
  assert.equal(d.operations.length,0)
  assert.equal(d.dependencies.length,0)
  assert.deepEqual(parseWeeks('1-3，5、7',8),[1,2,3,5,7])
  assert.throws(()=>parseWeeks('2-9',8))
})
test('matching a revision alone cannot authorize an altered draft or turn empty input into a replan',async()=>{
  const repo=await start()
  const rec=proposal(repo)
  await repo.saveDraft(rec,0)
  const cmd={...action('confirm',0,'IMPORT'),draftId:'local',draftVersion:1}
  const edited=structuredClone(rec)
  edited.draft.operations[0].value.title='未保存的篡改'
  await assert.rejects(repo.command(cmd,(s,a)=>confirmDraft(s,a,edited)),/最新/)
  assert.equal(repo.state.schedule.revision,0)
  drop(rec.draft,'t')
  assert.equal(rec.draft.plan,null)
  rec.draft.plan=offline(previewRequest(repo.state,rec.draft,now,'plan'))
  rec.version=2
  await repo.saveDraft(rec,1)
  cmd.draftVersion=2
  await assert.rejects(repo.command(cmd,(s,a)=>confirmDraft(s,a,rec)),/没有可导入/)
  assert.equal(repo.state.schedule.revision,0)
})
test('course period and week ranges keep parity and discontinuities',async()=>{
  const {periodLabel,teachingWeeks}=await import('../../frontend/entry/src/main/ets/domain/Time.ts')
  assert.equal(periodLabel(2,2),'2')
  assert.equal(periodLabel(1,3),'1–3')
  assert.equal(teachingWeeks([2,4,6,8]),'第 2–8 周（双周）')
  assert.equal(teachingWeeks([1,3,5,7]),'第 1–7 周（单周）')
  assert.equal(teachingWeeks([2,1,3,5,6,7,12]),'第 1–3、5–7、12 周')
})

test('NDJSON import stream parses chunked real stages, validates draft, handles errors and plain JSON fallback',async()=>{
  const {ImportStreamParser}=await import('../../frontend/entry/src/main/ets/domain/ImportProgress.ts')
  const repo=await start()
  const draft=proposal(repo).draft
  const stages=[]
  const parser=new ImportStreamParser(s=>stages.push(s.id+':'+s.label))
  const stream=[
    JSON.stringify({type:'stage',stage:'RECOGNIZING',message:'正在识别'}),
    JSON.stringify({type:'stage',stage:'UNDERSTANDING',message:'正在理解'}),
    JSON.stringify({type:'stage',stage:'ORGANIZING',message:'正在整理'}),
    JSON.stringify({type:'stage',stage:'PLANNING',message:'正在结合已有日程规划'}),
    JSON.stringify({type:'stage',stage:'DONE',message:'预览生成完成'}),
    JSON.stringify({type:'result',draft})
  ].join('\n')+'\n'
  // Feed arbitrary small chunks splitting lines and multibyte characters at odd offsets.
  for (let i=0;i<stream.length;i+=17) parser.push(stream.slice(i,i+17))
  const parsed=parser.finish()
  assert.deepEqual(stages,[
    'RECOGNIZING:正在识别',
    'UNDERSTANDING:正在理解',
    'ORGANIZING:正在整理',
    'PLANNING:正在结合已有日程规划',
    'DONE:预览生成完成'
  ])
  assert.equal(parsed.id,draft.id)

  // Streamed error frame surfaces server message cleanly.
  const errParser=new ImportStreamParser()
  errParser.push(JSON.stringify({type:'stage',stage:'RECOGNIZING',message:'正在识别'})+'\n')
  errParser.push(JSON.stringify({type:'error',error:{requestId:'r',code:'MODEL_TIMEOUT',message:'识别超时，原始输入已保留。',retryable:true,details:[]}})+'\n')
  assert.throws(()=>errParser.finish(),/识别超时/)

  // Invalid draft payload inside result frame is rejected by schema check.
  const badParser=new ImportStreamParser()
  assert.throws(()=>badParser.push(JSON.stringify({type:'result',draft:{id:'bad'}})+'\n'),/格式有误/)

  // Backward compatibility: plain JSON Draft without NDJSON envelope still succeeds.
  const plainParser=new ImportStreamParser()
  plainParser.push(JSON.stringify(draft))
  assert.equal(plainParser.finish().id,draft.id)
})
