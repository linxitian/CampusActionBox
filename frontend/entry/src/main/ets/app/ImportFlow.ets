import { Model, uuid, action } from './Model'
import { snapshot, copy, DraftRecord, State, Action } from '../domain/State'
import { Draft, PlanRequest, Item, Ambiguity } from '../domain/Contracts'
import { isManual, onlyUntimed, repeatSource, confirmDraft, previewRequest, draftItems, previewRows, DiffRow } from '../domain/Draft'
import { devicePlan } from '../data/Device'
import { improve, solveChecked, Solution } from '../domain/Horizon'
import { validatePlan } from '../domain/Planner'
import { requireRule } from '../domain/Rules'
import { pendingItems, partialDraft, textDraft, upgradePreview } from '../domain/Pending'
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
  private saving:Promise<void>=Promise.resolve()
  private handle:number=-1
  private generation:number=0

  constructor(vm: Model) { this.vm=vm }

  @Computed
  get draft():Draft|null { return this.record.draft }
  @Computed
  get items():Item[] { return this.draft?draftItems(this.draft):[] }
  @Computed
  get rows():DiffRow[] { return this.draft?previewRows(this.vm.data,this.draft):[] }
  @Computed
  get blocked():boolean {
    return !!this.draft?.ambiguities.some((q:Ambiguity)=>q.blocking)
  }

  load(record?:DraftRecord):void {
    clearTimeout(this.handle)
    this.generation++
    this.record=record?copy(record):blankRecord()
    this.error=''
    this.instruction=''
    this.busy=''
    this.stage=''
    this.completedStages=[]
    this.changed=false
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
    const next=copy(this.record)
    if (images.length || text.trim()) {
      next.manualPlan=false
      next.supplement=false
      next.keepSourceImage=false
      next.repeatedSource=false
    }
    next.text=text
    next.images=images
    next.referenceAt=ref
    next.status='PENDING'
    next.hash=''
    this.record=next
    this.error=''
    clearTimeout(this.handle)
    this.handle=setTimeout(():void=>{
      this.save().catch((e:Error)=>{this.error=e.message})
    },360)
  }

  async save():Promise<void> {
    clearTimeout(this.handle)
    const repo=this.vm.repo
    if (!repo || (!this.record.version && !this.record.text.trim() && !this.record.images.length && !this.draft)) return
    const id=this.record.id
    const run=this.saving.then(async()=>{
      if (id!==this.record.id) return
      const current=copy(this.record)
      const version=current.version
      current.version++
      current.updatedAt=Date.now()
      await repo.saveDraft(current,version)
      if (this.record.id===id) {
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
      uuid,()=>this.vm.schedule.revision===d.baseRevision)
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
      const prior=copy(this.record)
      if (prior.lastInput) {
        prior.text=prior.lastInput.text
        prior.images=prior.lastInput.images
        prior.referenceAt=prior.lastInput.referenceAt
        prior.hash=prior.lastInput.hash
      } else if (!prior.hash && (prior.images.length || prior.text)) {
        prior.hash=await this.vm.client.hash(prior)
      }
      prior.status='READY'
      this.record=prior
      await this.save()
    }
    const d=copy(this.record.draft)
    if (d && upgradePreview(this.vm.data,d,uuid)) {
      await this.review(d)
      await this.accept(d,false)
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

  async supplement(id:string=''):Promise<void> {
    if (this.busy)return
    const items=pendingItems(this.vm.schedule,id?[]:this.vm.data.options.hiddenPending).filter(i=>!id || i.id===id)
    if (!items.length)return
    try {
      await this.save()
      this.load()
      this.record.manualPlan=false
      this.record.supplement=true
      this.busy='正在读取日程'
      const d=partialDraft(this.vm.data,items,uuid())
      await this.propose(d)
      await this.accept(d,false)
      this.vm.go('preview')
    } catch(e) {this.vm.failure(e as Error)}
    finally {this.busy=''}
  }

  async accept(d:Draft,remember:boolean):Promise<void> {
    const next=copy(this.record)
    next.previous=remember?next.draft:null
    next.draft=d
    next.lastInput={text:next.text,images:next.images,referenceAt:next.referenceAt,hash:next.hash}
    next.status='READY'
    this.record=next
    await this.save()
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
      let d=await this.vm.client.analyze(this.record,req,id,(s:ImportStage)=>{
        if (generation!==this.generation || s.id==='DONE') return
        this.setStage(s.id,s.label)
      })
      if (generation!==this.generation) return
      requireRule(d.baseRevision===req.revision && (!d.plan || d.plan.requestId===id),'识别版本不匹配，请重试')
      const asSource=!d.operations.length && !d.ambiguities.some(q=>!!q.courseChange)
      if(asSource) {
        const original=textDraft(this.vm.data,this.record.text,d.id,uuid(),this.record.images.length)
        original.notices=['未识别到具体安排，已按原内容保留。'].concat(original.notices ?? [])
        d=original
      }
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
      next.keepSourceImage=asSource && !!next.images.length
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

  async whole():Promise<void> {
    if (this.busy) return
    await this.save()
    this.load()
    this.record.manualPlan=true
    this.busy='核对可用时间'
    try {
      const d:Draft={id:uuid(),baseRevision:this.vm.schedule.revision,draftRevision:1,operations:[],
        dependencies:[],dependencyReplaceItemIds:[],ambiguities:[],plan:null,summary:'重新规划未来日程',notices:[]}
      await this.propose(d)
      await this.accept(d,false)
      this.vm.go('preview')
    } catch (e) {this.vm.failure(e as Error)}
    finally {this.busy=''}
  }

  async planItem(id:string):Promise<void> {
    await this.modify((d:Draft)=>{
      const i=draftItems(d).find(v=>v.id===id)
      if(!i || !i.pendingTime || !['FLEXIBLE','PROJECT'].includes(i.kind))return
      i.pendingTime=null
      if(!i.estimatedMinutes)i.estimatedMinutes=i.remainingMinutes=Math.min(30,this.vm.schedule.preferences.preferredSessionMinutes)
    })
  }

  async adjust():Promise<void> {
    if (this.busy || !this.draft || !this.instruction.trim()) return
    const old=copy(this.draft)
    const generation=this.generation
    this.busy='正在修改这份预览'
    this.error=''
    try {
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
      requireRule(d.id===old.id && d.draftRevision===old.draftRevision+1 && (!d.plan || d.plan.requestId===requestId),
        '草稿已变化，未应用旧结果')
      await this.review(d,true)
      this.changed=d.baseRevision!==req.revision
      if (generation!==this.generation) return
      this.highlights=d.operations.filter((o,j)=>JSON.stringify(o)!==JSON.stringify(old.operations[j]))
        .map((o)=>JSON.stringify(o))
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
      for (const path of new Set<string>(old.images.concat(old.lastInput?.images ?? []))) {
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
      await this.save()
      const d=copy(this.draft)
      if (await this.review(d)) {
        d.draftRevision++
        await this.accept(d,false)
        this.changed=true
        return
      }
      const record=copy(this.record)
      const count=draftItems(d).length
      const pending=draftItems(d).filter(i=>(i.pendingTime || i.pendingCourses?.length) &&
        !this.vm.data.options.hiddenPending?.includes(i.id)).length
      const saved=count?(record.supplement?'已更新 ':'已保存 ')+count+' 项'+
        (pending?'，其中 '+pending+' 项信息待定':''):'已更新日程'
      const a=action(this.vm.data,d.operations.length?'IMPORT':'MANUAL_PLAN',d.operations.length?
        saved+(this.rows.length?'，调整 '+this.rows.length+' 个时段':''):'已应用新的规划',record.id,'INITIAL')
      a.draftId=record.id
      a.draftVersion=record.version
      if (d.plan) a.plan=d.plan
      this.busy='正在保存'
      const ok=await this.vm.commit(a,(state:State,cmd:Action)=>confirmDraft(state,cmd,record),false)
      if (!ok) return
      this.vm.path.clear()
      this.vm.select(0)
      this.vm.notify(pending?'已保存，'+pending+' 项信息待定，补全后可完整生效。':a.description,
        a.id,pending?'untimed':a.id)
      this.load()
      if (!this.vm.data.options.keepImages && !record.keepSourceImage) {
        for (const path of record.images) await this.vm.client.removeImage(path).catch(()=>{})
      }
    } catch (e) {this.error=(e as Error).message || '预览已过期，请重新核对'}
    finally {this.busy=''}
  }
}
