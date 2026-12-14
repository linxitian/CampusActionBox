import { Model, uuid, action } from './Model'
import { snapshot, copy, DraftRecord, State, Action } from '../domain/State'
import { Draft, PlanRequest, Item, Ambiguity, DraftOperation, UpsertItem, UpsertStep } from '../domain/Contracts'
import { isManual, onlyUntimed, repeatSource, confirmDraft, changedTargets, previewRequest, draftItems, draftSteps, DiffRow } from '../domain/Draft'
import { devicePlan } from '../data/Device'
import { improve, solveChecked, Solution } from '../domain/Horizon'
import { validatePlan } from '../domain/Planner'
import { requireRule } from '../domain/Rules'
import { capturePreview, needsReviewFor, savedRows, canResumeWithoutPrompt, revisedInput, nonempty, priorPreview, fingerprint, unusedImages } from '../domain/SavedDrafts'
import { autoSteps } from '../domain/AutoSteps'
import { workingDraft, participate, workItems, remember, threadKey, planSummary } from '../domain/Dialogue'
import { activatePending, needsTextParse, pendingItems, sourceTextOf, textDraft, upgradePreview } from '../domain/Pending'
import { localInput } from '../domain/Views'
import { calibrate } from '../domain/Calibration'
import { ImportStage, ImportStageId, stageLabel } from '../domain/ImportProgress'

export function blankRecord(): DraftRecord {
  const now=Date.now()
  return {id:uuid(),text:'',images:[],referenceAt:null,hash:'',draft:null,previous:null,version:0,
    status:'PENDING',createdAt:now,updatedAt:now}
}

@ObservedV2
export class ImportFlow {
  vm:Model
  @Trace record:DraftRecord=blankRecord()
  @Trace busy:string=''
  @Trace stage:ImportStageId|''=''
  @Trace completedStages:ImportStageId[]=[]
  @Trace error:string=''
  @Trace instruction:string=''
  @Trace highlights:string[]=[]
  @Trace changed:boolean=false
  @Trace needsReview:boolean=false
  private stored:string=''
  private saving:Promise<void>=Promise.resolve()
  private handle:number=-1
  private generation:number=0

  constructor(vm: Model) { this.vm=vm }

  @Computed
  get draft():Draft|null { return this.record.draft }
  @Computed
  get items():Item[] { return this.draft?draftItems(this.draft):[] }
  @Computed
  get rows():DiffRow[] { return savedRows(this.vm.data,this.record) }
  @Computed
  get blocked():boolean {
    return !!this.draft?.ambiguities.some((q:Ambiguity)=>q.blocking)
  }

  load(record?:DraftRecord):void {
    clearTimeout(this.handle)
    this.generation++
    this.record=record?copy(record):blankRecord()
    this.stored=record?fingerprint(record):''
    this.error=''
    this.instruction=record?.pendingInstruction ?? ''
    this.busy=''
    this.stage=''
    this.completedStages=[]
    this.changed=false
    this.needsReview=false
    this.highlights=[]
  }

  private setStage(id:ImportStageId,label?:string):void {
    if (this.stage && this.stage!=='SAVING' && this.stage!==id && !this.completedStages.includes(this.stage)) {
      this.completedStages=this.completedStages.concat([this.stage])
    }
    this.stage=id
    this.busy=label ?? stageLabel(id)
  }

  input(text:string,images:string[],ref:number|null):void {
    if (this.busy || (text===this.record.text && ref===this.record.referenceAt &&
      JSON.stringify(images)===JSON.stringify(this.record.images))) return
    const next=revisedInput(this.record,blankRecord(),text,images,ref)
    if (next.id!==this.record.id) {
      this.load()
      this.vm.notify('已另存新输入，原预览在「暂存的草稿」中')
    }
    this.record=next
    this.error=''
    this.autosave()
  }

  async beginImport():Promise<void> {
    if(this.busy)return
    this.busy='正在保存输入'
    try {
      await this.save()
      this.load()
      this.vm.go('import')
    } catch(e) {this.vm.failure(e as Error)}
    finally {this.busy=''}
  }

  private autosave():void {
    const id=this.record.id
    clearTimeout(this.handle)
    this.handle=setTimeout(():void=>{
      this.save().catch((e:Error)=>{if(this.record.id===id)this.error=e.message})
    },320)
  }

  editInstruction(value:string):void {
    if(this.busy || value===this.instruction)return
    this.instruction=value
    // Keep the text reactive without copying a full plan on every keystroke.
    this.record.pendingInstruction=value
    this.autosave()
  }

  reference(value:string):void {
    if(this.busy || value===this.record.referenceText)return
    if(this.record.status==='READY' && this.record.draft) {
      const next=revisedInput(this.record,blankRecord(),this.record.text,this.record.images,this.record.referenceAt)
      this.load()
      this.record=next
    }
    const next=copy(this.record)
    next.referenceText=value
    this.record=next
    this.autosave()
  }

  async save(explicit:boolean=false):Promise<void> {
    clearTimeout(this.handle)
    const repo=this.vm.repo
    if (!repo)return
    const id=this.record.id
    const run=this.saving.then(async()=>{
      if(id!==this.record.id || (!nonempty(this.record) && !this.record.version))return
      const current=copy(this.record)
      if(fingerprint(current)===this.stored && !(explicit && !current.version))return
      const version=current.version
      current.version++
      current.updatedAt=Date.now()
      await repo.saveDraft(current,version)
      if(this.record.id===id) {
        this.stored=fingerprint(current)
        const latest=copy(this.record)
        latest.version=current.version
        latest.updatedAt=current.updatedAt
        this.record=latest
      }
      this.vm.drafts=await repo.drafts()
    })
    this.saving=run.catch(()=>{})
    return run
  }

  async stash():Promise<void> {
    if(this.busy || !nonempty(this.record))return
    this.busy='暂存中'
    try {
      await this.save(true)
      const found=await this.vm.repo?.getDraft(this.record.id)
      requireRule(found && fingerprint(found)===fingerprint(this.record),'草稿未完整保存，请重试')
      this.load()
      this.vm.path.clear()
      this.vm.notify('已保存到「暂存的草稿」','','drafts')
    } catch(e) {this.error=(e as Error).message}
    finally {this.busy=''}
  }

  async openDraft(id:string):Promise<void> {
    if(this.busy)return
    this.busy='正在打开草稿'
    try {
      await this.save()
      const d=await this.vm.repo?.getDraft(id)
      if (!d) {
        await this.vm.refresh()
        this.vm.notify('草稿已处理')
        return
      }
      this.load(d)
      const atImport=this.vm.path.getAllPathName().slice(-1)[0]==='import'
      if (canResumeWithoutPrompt(d)) {
        await this.resume()
      } else if (!atImport)this.vm.go('import')
    } catch (e) {
      this.vm.failure(e as Error)
      if(!this.vm.path.size())this.vm.go('import')
    } finally {this.busy=''}
  }

  async discardDraft(id:string):Promise<void> {
    if(this.busy || !this.vm.repo)return
    this.busy='正在移除'
    try {
      await this.save()
      const repo=this.vm.repo
      const row=await repo.getDraft(id)
      if(row) {
        const version=row.version
        row.status='CANCELLED'
        row.updatedAt=Date.now()
        row.version++
        await repo.saveDraft(row,version)
        if(id===this.record.id)this.load()
        this.vm.drafts=await repo.drafts()
        for(const path of unusedImages(this.vm.data,this.vm.drafts,row))await this.vm.client.removeImage(path).catch(()=>{})
        this.vm.notify('已移除草稿')
      }
    } catch(e) {this.vm.failure(e as Error)}
    finally {this.busy=''}
  }

  async propose(d:Draft):Promise<void> {
    d.plan=null
    d.planDeferred=false
    if (onlyUntimed(d) || (!d.operations.length && !isManual(this.record)) || d.ambiguities.some(a=>a.blocking)) return
    const req=previewRequest(this.vm.data,d,Date.now(),uuid())
    try {
      const first=await solveChecked(req,(r:PlanRequest)=>this.vm.client.plan(r),devicePlan)
      await this.wider(d,first)
    } catch(err) {
      if (!d.operations.length) throw err as Error
      d.plan=null
      d.planDeferred=true
    }
  }
  async wider(d:Draft,solution:Solution):Promise<void> {
    const selected=await improve(solution,(r:PlanRequest)=>this.vm.client.plan(r),devicePlan,
      uuid,()=>this.vm.schedule.revision===d.baseRevision,
      d.planItemId?solution.request.snapshot.items.filter(i=>i.id!==d.planItemId).map(i=>i.id):[])
    d.plan=selected.result
    d.planDeferred=false
  }

  async review(d:Draft,newResponse:boolean=false):Promise<boolean> {
    if (onlyUntimed(d)) {
      d.plan=null
      if (d.baseRevision===this.vm.schedule.revision)return false
      d.baseRevision=this.vm.schedule.revision
      return true
    }
    if (!d.operations.length && !isManual(this.record)) {
      d.plan=null
      return false
    }
    if (d.ambiguities.some(a=>a.blocking)) return false
    if (!newResponse && d.planDeferred && !d.plan && d.operations.length && d.baseRevision===this.vm.schedule.revision)return false
    if (d.baseRevision!==this.vm.schedule.revision || !d.plan) {
      d.baseRevision=this.vm.schedule.revision
      await this.propose(d)
      return true
    }
    try {
      const req=previewRequest(this.vm.data,d,Date.now(),d.plan.requestId)
      validatePlan(req,d.plan)
      if (newResponse)await this.wider(d,{request:req,result:d.plan,fallback:false})
      return false
    } catch (_) {
      await this.propose(d)
      return true
    }
  }

  async resume(saved?:DraftRecord):Promise<void> {
    if (this.busy) return
    if (saved) this.load(saved)
    if (!this.record.draft) return
    if (this.record.status!=='READY') {
      await this.save()
      const prior=priorPreview(this.record,blankRecord())
      if(!prior.hash && (prior.images.length || prior.text))prior.hash=await this.vm.client.hash(prior)
      if(prior.id!==this.record.id)this.load()
      this.record=prior
      await this.save()
    }
    const d=copy(this.record.draft)
    if (d) {
      const upgraded=upgradePreview(this.vm.data,d,uuid)
      this.busy='核对草稿'
      try {
        // Opening a finished draft is read-only. Do not silently replan,
        // rewrite timestamps or reset the conversation on a list tap.
        if (upgraded) {
          const record=copy(this.record)
          record.draft=d
          capturePreview(this.vm.data,record,Date.now())
          this.record=record
          await this.save()
        }
        this.needsReview=needsReviewFor(this.record) && !this.blocked && (d.baseRevision!==this.vm.schedule.revision ||
          (!d.plan && !d.planDeferred && !onlyUntimed(d) && !!d.operations.length) ||
          (!this.record.repeatedSource && repeatSource(this.vm.data,this.record.hash)))
        if(needsReviewFor(this.record) && !this.needsReview && d.plan) {
          try {validatePlan(previewRequest(this.vm.data,d,Date.now(),d.plan.requestId),d.plan)}
          catch(_){this.needsReview=true}
        }
      } catch(e) {
        this.error=(e as Error).message || '当前日程已更改，原草稿仍保留'
      } finally {this.busy=''}
    }
    this.vm.go('preview')
  }

  async simple():Promise<void> {
    const text=this.record.text.trim()
    if (this.busy || (!text && !this.record.images.length)) return
    this.busy='正在整理日程'
    this.error=''
    const generation=this.generation
    try {
      await this.save()
      const hash=await this.vm.client.hash(this.record)
      const d=textDraft(this.vm.data,text,uuid(),uuid(),this.record.images.length)
      if(generation!==this.generation)return
      const next=copy(this.record)
      next.hash=hash
      next.repeatedSource=repeatSource(this.vm.data,hash)
      next.keepSourceImage=!!next.images.length
      this.record=next
      await this.accept(d,!!this.draft)
      this.changed=false
      if (this.vm.path.getAllPathName().slice(-1)[0]!=='preview')this.vm.go('preview')
    } catch(e) {this.error=(e as Error).message || '请检查输入'}
    finally {if(generation===this.generation)this.busy=''}
  }

  async supplement(target:string|string[]=''):Promise<boolean> {
    if (this.busy)return false
    const picked=Array.isArray(target)?new Set<string>(target):undefined
    const items=picked
      ? this.vm.schedule.items.filter(i=>picked.has(i.id) && ['PENDING','IN_PROGRESS'].includes(i.status) && !this.vm.data.deleted[i.id])
      : target
        ? this.vm.schedule.items.filter(i=>i.id===target && ['PENDING','IN_PROGRESS'].includes(i.status) && !this.vm.data.deleted[i.id])
        : pendingItems(this.vm.schedule,this.vm.data.options.hiddenPending)
    if (!items.length)return false
    try {
      await this.save()
      this.load()
      this.record.manualPlan=false
      this.record.supplement=true
      this.busy='正在读取日程'
      const d=workingDraft(this.vm.data,items,uuid())
      await this.propose(d)
      // Merely reading a saved item should not create another draft.
      await this.accept(d,false,false)
      this.vm.go('preview')
      return true
    } catch(e) {this.vm.failure(e as Error); return false}
    finally {this.busy=''}
  }

  async accept(d:Draft,remember:boolean,persist:boolean=true):Promise<void> {
    const next=copy(this.record)
    next.previous=remember?next.draft:null
    next.draft=d
    capturePreview(this.vm.data,next,Date.now())
    if (this.instruction && this.busy==='正在修改这份预览')next.pendingInstruction=''
    next.lastInput={text:next.text,images:next.images,referenceAt:next.referenceAt,hash:next.hash}
    next.status='READY'
    this.record=next
    this.needsReview=false
    if(persist)await this.save()
    else this.stored=fingerprint(next)
  }

  async analyze():Promise<void> {
    if (this.busy || (!this.record.text.trim() && !this.record.images.length)) return
    const generation=this.generation
    this.completedStages=[]
    this.stage=''
    this.setStage('SAVING','保存输入')
    this.error=''
    try {
      await this.save()
      const hash=await this.vm.client.hash(this.record)
      if (generation!==this.generation) return
      const req=snapshot(this.vm.data,Date.now())
      const id=uuid()
      this.setStage('RECOGNIZING','正在识别')
      const d=await this.vm.client.analyze(this.record,req,id,(s:ImportStage)=>{
        if (generation!==this.generation || s.id==='DONE') return
        this.setStage(s.id,s.label)
      })
      if (generation!==this.generation) return
      requireRule(d.baseRevision===req.revision && (!d.plan || d.plan.requestId===id),'识别版本不匹配，请重试')
      // A greeting or unrecognized image is not a task until the user opts in.
      upgradePreview(this.vm.data,d,uuid)
      const calibrated=calibrate(this.vm.data,d)
      if (!onlyUntimed(d) && (calibrated || (!d.plan && d.operations.length && !d.ambiguities.some(a=>a.blocking)))) {
        this.setStage('PLANNING','正在结合已有日程规划')
      }
      const updated=await this.review(d,true)
      if (generation!==this.generation) return
      const next=copy(this.record)
      next.hash=hash
      next.repeatedSource=repeatSource(this.vm.data,hash)
      next.keepSourceImage=false
      this.record=next
      await this.accept(d,false)
      this.changed=updated && !calibrated && d.baseRevision!==req.revision
      this.setStage('DONE','预览生成完成')
      if (this.vm.path.getAllPathName().slice(-1)[0]==='import') this.vm.go('preview')
      else this.vm.notify('导入预览已保存')
    } catch (e) {
      if (generation===this.generation) {
        this.error=(e as Error).message || '识别未完成，请重试'
        const saved=copy(this.record)
        saved.status='FAILED'
        this.record=saved
        await this.save().catch(()=>{})
      }
    } finally {
      if (this.generation===generation) {
        this.busy=''
        this.stage=''
        this.completedStages=[]
      }
    }
  }

  async whole(include:string[]=[],instruction:string='',focus:string=''):Promise<void> {
    if (this.busy) return
    await this.save()
    this.load()
    this.record.manualPlan=true
    this.busy='核对可用时间'
    try {
      const now=Date.now()
      const items=workItems(this.vm.data).filter(i=>(!focus || i.id===focus) && (!i.pendingTime || include.includes(i.id)))
      requireRule(items.length>0,'请先选择需要规划的任务')
      const rawIds=items.filter(i=>include.includes(i.id) && needsTextParse(i)).map(i=>i.id)
      const d=workingDraft(this.vm.data,items,uuid(),true,include.filter(id=>!rawIds.includes(id)),focus,now)
      let n=0
      if (rawIds.length) {
        this.busy='正在结合原文理解任务'
        for (const id of rawIds) {
          const target=draftItems(d).find(v=>v.id===id)
          if (!target) continue
          const added=await this.understandRawItem(d,target)
          if (added===null) activatePending(target,this.vm.zone,now)
          else n+=added
        }
      }
      this.busy='正在拆解任务和估时'
      n+=await this.breakdown(d)
      for(const i of draftItems(d))if(!i.estimatedMinutes)participate(i,this.vm.schedule.preferences,now)
      this.busy='正在规划各步时间'
      await this.propose(d)
      d.conversation=(d.conversation ?? []).concat([{user:focus?'只规划「'+items[0].title+'」':'结合我的日程规划未来的时间',
        assistant:(n?'已拆出 '+n+' 个步骤。':'')+planSummary(d.plan)+' 已确定的安排、课程和锁定时段保持不变。'}]).slice(-12)
      await this.accept(d,false)
      this.vm.go('preview')
      if(instruction.trim()) {
        this.busy=''
        this.instruction=instruction.trim()
        await this.adjust()
      }
    } catch (e) {this.vm.failure(e as Error)}
    finally {this.busy=''}
  }

  async forgetConversation():Promise<void> {
    if(!this.draft || this.busy)return
    const d=copy(this.draft)
    d.conversation=[]
    const key=threadKey(d)
    try {
      if(key)await this.vm.local((s:State)=>remember(s,key,[]))
      d.draftRevision++
      this.record.pendingInstruction=''
      await this.accept(d,false)
      this.highlights=[]
      this.instruction=''
      this.vm.notify('已清除本次对话，预览内容保留')
    } catch(e) {this.vm.failure(e as Error)}
  }

  private async breakdown(d:Draft,ids?:string[]):Promise<number> {
    const s=this.vm.schedule
    return autoSteps(s,d,(i:Item)=>this.vm.client.breakdown(i,s.preferences,uuid()),Date.now(),ids)
  }

  private async understandRawItem(d:Draft,i:Item):Promise<number|null> {
    const raw=sourceTextOf(i).slice(0,1500)
    if (!raw || !needsTextParse(i)) return null
    const itemOp=d.operations.find(o=>o.op==='UPSERT_ITEM' && (o as UpsertItem).value.id===i.id) as UpsertItem|undefined
    if (!itemOp) return null
    const existingSteps=draftSteps(d,i.id)
    const stepOps:DraftOperation[]=d.operations.filter(o=>o.op==='UPSERT_STEP' && (o as UpsertStep).value.itemId===i.id)
    const stepIds=new Set<string>(existingSteps.map(x=>x.id))
    const req=snapshot(this.vm.data,Date.now())
    const single:Draft={
      id:d.id,baseRevision:req.revision,draftRevision:d.draftRevision,
      operations:[copy(itemOp),...copy(stepOps)],
      dependencies:copy(d.dependencies.filter(e=>stepIds.has(e.predecessorId) && stepIds.has(e.successorId))),
      dependencyReplaceItemIds:existingSteps.length?[i.id]:[],ambiguities:[],plan:null,summary:d.summary
    }
    const refNote=this.record.referenceAt && !this.record.supplement?
      '（通知发布时间：'+localInput(this.record.referenceAt,this.vm.zone)+'）':''
    const prompt='结合原文中的日期、时间段、截止时间、地点、预计用时和关联课程等信息补全第 1 项并自动规划'+refNote+'：'+raw
    try {
      const requestId=uuid()
      const refined=await this.vm.client.refine(single,req,prompt,requestId)
      if (refined.id!==single.id || refined.draftRevision!==single.draftRevision+1 || refined.replyOnly) return null
      const ri=draftItems(refined).find(v=>v.id===i.id)
      if (!ri || !['FLEXIBLE','PROJECT'].includes(ri.kind) || ri.pendingTime) return null
      itemOp.value=copy(ri)
      let added=0
      const newStepOps=refined.operations.filter(o=>o.op==='UPSERT_STEP' && (o as UpsertStep).value.itemId===i.id) as UpsertStep[]
      if (!existingSteps.length && newStepOps.length) {
        const addedIds=new Set<string>(newStepOps.map(o=>o.value.id))
        for (const op of newStepOps) d.operations.push(copy(op))
        d.dependencies=d.dependencies.concat(copy(refined.dependencies.filter(e=>addedIds.has(e.predecessorId) && addedIds.has(e.successorId))))
        if (!d.dependencyReplaceItemIds.includes(i.id)) d.dependencyReplaceItemIds.push(i.id)
        added=newStepOps.length
      }
      return added
    } catch (_) {
      return null
    }
  }

  async planItem(id:string):Promise<void> {
    if(!this.draft || this.busy)return
    const d=copy(this.draft)
    const i=draftItems(d).find(v=>v.id===id)
    if(!i || !['FLEXIBLE','PROJECT'].includes(i.kind))return
    const now=Date.now()
    const rawPending=needsTextParse(i)
    this.busy=rawPending?'正在理解原文并规划':'正在拆解步骤和估时'
    this.error=''
    try {
      let n=0
      if (rawPending) {
        const added=await this.understandRawItem(d,i)
        if (added===null) {
          activatePending(i,this.vm.zone,now)
          n=await this.breakdown(d,[id])
        } else {
          n=added || await this.breakdown(d,[id])
        }
      } else {
        activatePending(i,this.vm.zone,now)
        n=await this.breakdown(d,[id])
      }
      const target=draftItems(d).find(v=>v.id===id) ?? i
      participate(target,this.vm.schedule.preferences,now)
      d.draftRevision++
      d.baseRevision=this.vm.schedule.revision
      this.busy='正在规划各步时间'
      await this.propose(d)
      const reply=(n?'已将「'+target.title+'」拆为 '+n+' 步。':'按现有工作量安排。')+planSummary(d.plan)
      d.conversation=(d.conversation ?? []).concat([{user:'自动规划「'+target.title+'」',assistant:reply}]).slice(-12)
      await this.accept(d,true)
    } catch(e) {this.error=(e as Error).message}
    finally {this.busy=''}
  }

  async adjust(showReply?:()=>void):Promise<void> {
    if (this.busy || !this.draft || !this.instruction.trim()) return
    const old=copy(this.draft)
    const generation=this.generation
    this.busy='正在修改这份预览'
    this.error=''
    try {
      await this.save()
      const req=snapshot(this.vm.data,Date.now())
      if (old.baseRevision!==req.revision) {
        // A tick or unrelated edit should not eat a typed instruction. Each target
        // still has an expected revision, checked by both overlay implementations.
        old.baseRevision=req.revision
        old.plan=null
      }
      const requestId=uuid()
      const d=await this.vm.client.refine(old,req,this.instruction.trim(),requestId)
      if (generation!==this.generation) return
      requireRule(d.id===old.id && d.draftRevision===old.draftRevision+1 && (d.replyOnly || !d.plan || d.plan.requestId===requestId),
        '草稿已变化，未应用旧结果')
      if(d.replyOnly) {
        const next=copy(this.record)
        requireRule(next.draft && d.conversation?.length,'没有收到有效答复')
        next.draft.conversation=copy(d.conversation)
        next.draft.draftRevision=d.draftRevision
        next.pendingInstruction=''
        this.record=next
        this.instruction=''
        this.highlights=[]
        await this.save()
        if(showReply)showReply()
        return
      }
      await this.review(d,true)
      this.changed=d.baseRevision!==req.revision
      if (generation!==this.generation) return
      this.highlights=changedTargets(old,d,this.vm.schedule.blocks)
      await this.accept(d,true)
      this.instruction=''
    } catch (e) {this.error=(e as Error).message || '未能调整，原预览仍保留'}
    finally {if (generation===this.generation) this.busy=''}
  }

  async modify(mutation:(d:Draft)=>void,calculate:boolean=true):Promise<boolean> {
    if (!this.draft || this.busy) return false
    this.busy='校验预览'
    this.error=''
    try {
      const d=copy(this.draft)
      mutation(d)
      d.draftRevision++
      d.baseRevision=this.vm.schedule.revision
      if (calculate) await this.propose(d)
      await this.accept(d,true)
      this.highlights=[]
      this.changed=false
      return true
    } catch (e) {
      this.error=(e as Error).message || '请检查填写的内容'
      this.vm.notify(this.error)
      return false
    } finally {this.busy=''}
  }

  async previous():Promise<void> {
    if (!this.record.previous || this.busy || !this.draft) return
    const d=copy(this.record.previous)
    d.draftRevision=this.draft.draftRevision+1
    this.busy='恢复上一版'
    try {
      this.changed=await this.review(d)
      await this.accept(d,false)
      this.highlights=[]
      this.error=''
    } catch (e) { this.error=(e as Error).message }
    finally {this.busy=''}
  }

  async discard():Promise<void> {
    if (this.busy) return
    const old=copy(this.record)
    old.status='CANCELLED'
    this.record=old
    try {
      await this.save()
      for (const path of unusedImages(this.vm.data,this.vm.drafts,old)) {
        await this.vm.client.removeImage(path).catch(()=>{})
      }
      this.load()
      this.vm.path.clear()
      this.vm.notify('已取消，原日程未改变')
    } catch (err) { this.vm.failure(err as Error) }
  }

  async confirm():Promise<void> {
    if (this.busy || !this.draft || this.blocked) return
    this.busy='核对最新日程'
    this.error=''
    try {
      await this.save(true)
      const d=copy(this.draft)
      const repeated=repeatSource(this.vm.data,this.record.hash)
      if (await this.review(d) || this.needsReview || (!this.record.repeatedSource && repeated)) {
        const next=copy(this.record)
        next.repeatedSource=repeated
        d.draftRevision++
        next.draft=d
        capturePreview(this.vm.data,next,Date.now())
        this.record=next
        await this.save(true)
        this.needsReview=false
        this.changed=true
        return
      }
      const record=copy(this.record)
      const count=draftItems(d).length
      const pending=draftItems(d).filter(i=>(i.pendingTime || i.pendingCourses?.length) &&
        !this.vm.data.options.hiddenPending?.includes(i.id)).length
      const saved=count?(record.supplement?'已更新 ':'已保存 ')+count+' 项'+
        (pending?'，其中 '+pending+' 项信息待定':''):'已更新日程'
      const a=action(this.vm.data,record.manualPlan?'MANUAL_PLAN':'IMPORT',!record.manualPlan?
        saved+(this.rows.length?'，调整 '+this.rows.length+' 个时段':''):'已应用新的规划',record.id,record.manualPlan?'MANUAL':'INITIAL')
      a.draftId=record.id
      a.draftVersion=record.version
      if (d.plan) a.plan=d.plan
      this.busy='正在保存'
      const ok=await this.vm.commit(a,(state:State,cmd:Action)=>confirmDraft(state,cmd,record),false)
      if (!ok) return
      this.vm.path.clear()
      this.vm.notify(pending?'已保存，'+pending+' 项信息待定，补全后可完整生效。':a.description,
        a.id,pending?'untimed':a.id)
      this.load()
      for(const path of unusedImages(this.vm.data,this.vm.drafts,record))await this.vm.client.removeImage(path).catch(()=>{})
    } catch (e) {this.error=(e as Error).message || '预览已过期，请重新核对'}
    finally {this.busy=''}
  }
}
