import { retire } from '../domain/Reconcile'
import { Leaving, departures } from '../domain/Transitions'
import { refreshCards } from '../form/Projection'
import { accessibility } from '@kit.AccessibilityKit'
import { KeyboardAvoidMode } from '@kit.ArkUI'
import { systemDateTime } from '@kit.BasicServicesKit'
import { common, ConfigurationConstant } from '@kit.AbilityKit'
import { util } from '@kit.ArkTS'
import { relationalStore } from '@kit.ArkData'
import { openDatabase } from '../data/Database'
import { Maintenance } from '../domain/Maintenance'
import { DeviceReminders, devicePlan } from '../data/Device'
import { PlanRequest } from '../domain/Contracts'
import { Client } from '../data/Client'
import { ArkDriver } from '../data/ArkDriver'
import { Repository, Mutation } from '../data/Repository'
import { Action, Change, DraftRecord, State, emptyState } from '../domain/State'
import { Item, Block, Snapshot } from '../domain/Contracts'
import { repairAfterCommand } from '../domain/Planner'
import { activeEvent, finish, reopen, cancel, cancelMany } from '../domain/Lifecycle'
import { followToday, configureZone, dateKey, ms, inDay, at, calendar } from '../domain/Time'
import { inbox, hasUnreadAlert } from '../domain/Inbox'
import { parts, totals, Totals, DayView, dayView, taskList } from '../domain/Views'

export class Route {
  id: string = ''
  slot: string = ''
  constructor(id: string = '', slot: string = '') {
    this.id = id
    this.slot = slot
  }
}

export function uuid(): string {
  return util.generateRandomUUID(true)
}

export function action(state: State, type: string, title: string, target: string = '', reason: string = 'ITEM_CHANGED'): Action {
  return { id:uuid(),type:type,actor:'USER',base:state.schedule.revision,at:Date.now(),
    reason:reason,target:target,description:title }
}

@ObservedV2
export class Model {
  @Trace data: State = emptyState()
  @Trace now: number = Date.now()
  @Trace notifications:boolean=false
  @Trace notificationNote:string=''
  @Trace systemReminders:number=0
  @Trace planning:boolean=false
  provider?:DeviceReminders
  worker?:Maintenance
  @Trace reduceSystem:boolean=false
  private reduceListener=(v:boolean):void=>{this.reduceSystem=v}
  @Trace ready: boolean = false
  @Trace error: string = ''
  @Trace tab: number = 0
  @Trace selected: string = ''
  @Trace focusDay: string = ''
  @Trace focusId: string = ''
  @Trace focusTick: number = 0
  @Trace single: boolean = false
  @Trace toast: string = ''
  @Trace undoId: string = ''
  @Trace changes: Change[] = []
  @Trace drafts: DraftRecord[] = []
  @Trace showQuick: boolean = false
  @Trace quickSlot: string = ''
  @Trace quickStart: number = 0
  @Trace quickEnd: number = 0
  guardPreferenceBack?:()=>boolean
  guardUntimedBack?:()=>boolean
  @Trace showSearch:boolean=false
  @Trace search: string = ''
  @Trace filter: number = 0
  @Trace courseFilter:string=''
  @Trace lastTab: number = -1
  @Trace returnRoute: Route = new Route()
  @Trace noticeKey: string = ''
  readonly path: NavPathStack = new NavPathStack()
  readonly client:Client=new Client()
  repo?: Repository
  db?: relationalStore.RdbStore
  context?: common.UIAbilityContext
  ui?: UIContext
  timer: number = -1
  toastTimer: number = -1
  @Trace replacing:boolean=false
  private notificationJob?:Promise<void>
  private maintenance?:Promise<void>
  private resuming:boolean=false
  @Trace leaving:Leaving[]=[]
  private exitTimers:Set<number>=new Set<number>()
  private committing: Set<string> = new Set<string>()

  @Computed
  get schedule(): Snapshot { return this.data.schedule }
  @Computed
  get zone(): string { return this.data.schedule.preferences.timezone }
  @Computed
  get today(): string { return dateKey(this.now,this.zone) }
  @Computed
  get day(): DayView { return dayView(this.data,this.now,this.selected) }
  @Computed
  get stats(): Totals { return totals(this.data,this.now) }
  @Computed
  get unreadAlert(): boolean { return hasUnreadAlert(inbox(this.data,this.drafts,this.changes,this.now),this.now) }

  async init(ui: UIContext): Promise<void> {
    this.ui = ui
    ui.setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE_WITH_CARET)
    this.context = ui.getHostContext() as common.UIAbilityContext
    this.error = ''
    try {
      try {
        this.reduceSystem=accessibility.isAnimationReduceEnabledSync()
        accessibility.onAnimationReduceStateChange(this.reduceListener)
      } catch(_) {}
      configureZone(systemDateTime.getTimezoneSync())
      const db = await openDatabase(this.context)
      this.db = db
      this.repo = new Repository(new ArkDriver(db), (state: State) => {
        if (!this.ready || this.data.schedule.revision!==state.schedule.revision) refreshCards(state).catch(()=>{})
        if (this.ready && this.motion(1) && this.committing.size && this.data.completions.length<state.completions.length) {
          const oldRows=this.tab===1?taskList(this.data,this.now,this.filter,this.search,this.courseFilter):[]
          const out=departures(this.data,state,this.committing,this.day.day,this.tab===0?this.day.blocks:[],oldRows)
          if (out.length) {
            this.leaving=this.leaving.concat(out)
            const id=setTimeout(()=>{
              this.exitTimers.delete(id)
              ui.animateTo({duration:this.motion(270),curve:Curve.EaseOut},()=>{
                this.leaving=this.leaving.filter(v=>!out.some(x=>x.id===v.id))
              })
            },190)
            this.exitTimers.add(id)
          }
        }
        if (!this.ready || state.options.reducedMotion || this.reduceSystem) {
          this.data = state
        } else {
          ui.animateTo({duration:280,curve:Curve.EaseOut}, () => { this.data = state })
        }
      },repairAfterCommand)
      await this.repo.start()
      try {
        await this.client.init(this.context)
      } catch (_) {
        this.notify('本机服务未连接，可在设置中配置')
      }
      this.applyTheme()
      this.single = this.data.options.view === 'day'
      this.focusDay = this.today
      await this.refresh()
      this.provider=new DeviceReminders(this.context)
      this.worker=new Maintenance(this.repo,(req:PlanRequest)=>this.client.plan(req,true),devicePlan,
        ()=>this.syncDevice(),uuid,(message:string,id:string)=>{
          this.refresh().catch(()=>{})
          if (!this.undoId && this.data.options.notifyChanges) this.notify('已更新执行时间',id,id)
        })
      this.ready = true
      this.resume()
      this.timer=setInterval(() => { this.tick() },15000)
    } catch (e) {
      this.error = '暂时无法打开本地数据。原数据仍保留。' + (e as Error).message
    }
  }

  applyTheme():void {
    const mode=this.data.options.theme
    this.context?.getApplicationContext().setColorMode(mode==='dark'?ConfigurationConstant.ColorMode.COLOR_MODE_DARK:
      mode==='light'?ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT:ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET)
  }

  async local(mutate:(state:State)=>void):Promise<void> {
    if (!this.repo) throw Error('请等待应用完成启动')
    const oldTheme=this.data.options.theme
    const oldView=this.data.options.view
    await this.repo.updateLocal(mutate,Date.now())
    if (this.data.options.theme!==oldTheme) this.applyTheme()
    if (this.data.options.view!==oldView) this.single=this.data.options.view==='day'
    this.maintain(true)
  }

  async syncDevice():Promise<void> {
    if (this.replacing) return
    if (!this.notificationJob) {
      this.notificationJob=this.synchronizeReminders().finally(()=>{this.notificationJob=undefined})
    }
    await this.notificationJob
  }

  private async synchronizeReminders():Promise<void> {
    if (!this.provider || !this.repo) return
    try {
      this.notifications=await this.provider.enabled()
      this.systemReminders=await this.provider.reconcile(this.repo)
      const pending=this.repo.state.reminders.filter(r=>r.desired==='SCHEDULED' && r.at>Date.now()).length
      this.notificationNote=this.notifications?'系统已登记 '+this.systemReminders+' 条'+
        (pending>this.systemReminders?'，其余保留在应用内并按时间补位':''):'未授权，使用应用内提醒'
    } catch (e) {
      this.notificationNote='系统提醒暂不可用，使用应用内提醒'
      throw e as Error
    }
  }

  async replaceData(raw:string|null,base:number):Promise<void> {
    if (this.replacing || !this.repo || !this.provider) throw Error('请稍后重试')
    this.replacing=true
    try {
      await this.notificationJob?.catch(()=>{})
      await this.repo.replace(raw,base,Date.now(),()=>retire(this.provider!))
      this.selected=''
      this.focusDay=this.today
      this.focusId=''
      this.lastTab=-1
      this.single=this.data.options.view==='day'
      this.search=''
      this.filter=0
      this.courseFilter=''
      this.showSearch=false
      this.showQuick=false
      this.quickSlot=''
      this.drafts=[]
      this.changes=[]
      this.now=Date.now()
      this.applyTheme()
      this.path.clear(false)
      this.select(0)
      let warning=''
      try {
        if (!raw) await this.client.forgetConnection()
        await this.client.discardUnused(new Set<string>(),'')
      } catch (_) {warning='，部分本地文件仍需清理'}
      this.notify((raw?'已恢复备份':'已清除个人数据')+warning)
    } finally {
      this.replacing=false
      this.maintain(true)
    }
  }

  async permission():Promise<void> {
    try {
      await this.provider?.requestPermission()
    } catch (_) {
      this.notificationNote='未取得通知权限，使用应用内提醒'
    }
    this.maintain(true)
  }

  maintain(resume:boolean=false):void {
    if(!this.worker || !this.ready || this.replacing || this.resuming)return
    this.planning=true
    this.maintenance=this.worker.drain(resume).catch(()=>{this.notificationNote='部分更新将在恢复前台时重试'})
      .finally(()=>{this.planning=false})
  }

  private advance(now:number,previous:string=this.today):void {
    this.now=now
    const current=this.today
    if(current!==previous) {
      this.selected=followToday(this.selected,previous,current)
      this.focusDay=followToday(this.focusDay,previous,current)
    }
  }

  resume():void {
    if(!this.ready || this.replacing || this.resuming)return
    this.resuming=true
    this.resumeOnce().catch((e:Error)=>this.failure(e)).finally(()=>{
      this.resuming=false
      this.maintain(true)
    })
  }

  private async resumeOnce():Promise<void> {
    const previous=this.today
    const zone=systemDateTime.getTimezoneSync()
    configureZone(zone)
    const repo=this.repo
    if(repo && zone && zone!==this.zone) {
      // Let any previous replan finish before advancing the revision for a zone change.
      await this.maintenance
      if(!this.ready || this.replacing || this.repo!==repo)return
      for(let attempt=0;attempt<2 && repo.state.schedule.preferences.timezone!==zone;attempt++) {
        const a=action(repo.state,'TIMEZONE','已按系统时区核对日程','','PREFERENCE_CHANGED')
        a.actor='SYSTEM'
        try {
          await repo.command(a,(s:State)=>{s.schedule.preferences.timezone=zone})
          await this.refresh()
          break
        }catch(e){
          if(attempt || a.base===repo.state.schedule.revision)throw e as Error
        }
      }
    }
    this.advance(Date.now(),previous)
    if(previous!==this.today)refreshCards(this.data).catch(()=>{})
  }

  tick(): void {
    if(this.resuming || this.replacing || !this.ready)return
    const now=Date.now()
    if (Math.floor(now/60000)!==Math.floor(this.now/60000)) {
      this.advance(now)
      this.maintain()
      refreshCards(this.data).catch(()=>{})
    }
  }

  close(): void {
    this.ready=false
    this.worker?.stop()
    for(const t of this.exitTimers)clearTimeout(t)
    this.exitTimers.clear()
    try { accessibility.offAnimationReduceStateChange(this.reduceListener) } catch(_) {}
    clearInterval(this.timer)
    clearTimeout(this.toastTimer)
    this.db?.close()
  }

  async refresh(): Promise<void> {
    if (!this.repo) return
    this.changes=await this.repo.changes()
    this.drafts=await this.repo.drafts()
  }

  motion(ms: number): number { return this.reduceSystem || this.data.options.reducedMotion ? 0 : ms }
  item(id:string):Item|undefined { return this.schedule.items.find((v:Item)=>v.id===id) }
  block(id:string):Block|undefined {
    const base=this.schedule.blocks.find((b:Block)=>b.id===id)
    if (base) return base
    const day=this.focusDay||this.today
    return calendar(this.schedule,at(inDay(day,-8),0,this.zone),at(inDay(day,9),0,this.zone))
      .find((b:Block)=>b.id===id)
  }

  go(name:string,id:string='',slot:string=''):void {
    this.path.pushPathByName(name,new Route(id,slot),this.motion(1)>0)
  }
  back():void { this.path.pop(this.motion(1)>0) }
  select(i:number):void {
    if (i!==this.tab) {
      this.lastTab=-1
      this.ui?.animateTo({duration:this.motion(180),curve:Curve.EaseOut},()=>{this.tab=i})
    }
  }
  locateStart(i:Item):void {
    const h=i.pendingTime
    if(!h?.localDate || h.startMinute===null || h.endMinute!==null)return
    this.lastTab=-1
    this.focusDay=h.localDate
    this.focusId='point:'+i.id
    this.focusTick++
    this.path.clear(false)
    this.tab=2
  }
  locate(b:Block,itemId:string=''):void {
    this.lastTab=itemId ? this.tab : -1
    this.returnRoute=new Route(itemId,b.id)
    this.focusDay=dateKey(ms(b.startAt),this.zone)
    this.focusId=b.id
    this.focusTick++
    this.path.clear(false)
    this.tab=2
  }

  notify(text:string,undo:string='',route:string=''):void {
    clearTimeout(this.toastTimer)
    this.undoId=undo
    this.noticeKey=route
    this.toast=text
    this.toastTimer=setTimeout(()=>{ this.toast='';this.undoId='';this.noticeKey='' }, undo?6500:3700)
  }

  failure(e: Error):void {this.notify(e.message || '操作未完成，请重试')}

  async commit(a:Action,mutate:Mutation,feedback=true):Promise<boolean> {
    const repo=this.repo
    if (!repo) return false
    try {
      const changed=await repo.command(a,mutate)
      if (changed) {
        this.advance(Date.now())
        if (feedback) this.notify(a.description,a.id)
        await this.refresh()
        this.maintain()
      }
      return changed
    } catch (err) {
      this.failure(err as Error)
      return false
    }
  }

  async undo(id:string):Promise<void> {
    if (!id || !this.repo) return
    try {
      const priorLen=this.repo.state.messages.length
      const priorLast=this.repo.state.messages[priorLen-1] ?? ''
      const a=action(this.data,'UNDO','已撤销',id,'TASK_REOPENED')
      if (await this.repo.undo(a,id)) {
        const msgs=this.repo.state.messages
        const last=msgs[msgs.length-1] ?? ''
        const note=last.includes('前置进度') && (msgs.length!==priorLen || last!==priorLast)?last:''
        this.advance(Date.now())
        this.notify(note?'已撤销 · '+note:'已撤销这次操作')
        await this.refresh()
        this.maintain()
      } else this.notify('这项内容已有后续变化，没有可撤销的修改')
    } catch (e) { this.failure(e as Error) }
  }

  complete(id:string,stepId:string='',confirmed:boolean=false):void {
    const item=this.item(id)
    if (!item || item.kind==='COURSE' || this.committing.has(stepId||id)) return
    if (!stepId && !confirmed && parts(this.schedule,id).some(v=>v.status!=='COMPLETED')) {
      this.confirm('结束整个目标？','保留各步骤的真实进度，并释放后续已安排的时间。','结束目标',
        ()=>this.complete(id,stepId,true))
      return
    }
    this.committing.add(stepId||id)
    const a=action(this.data,stepId?'STEP_FINISH':'FINISH',stepId?'已完成这一步':'已完成「'+item.title+'」',id,
      stepId?'STEP_COMPLETED':'TASK_COMPLETED')
    this.commit(a,(state:State,cmd:Action)=>finish(state,cmd,id,stepId || null,confirmed))
      .finally(()=>{this.committing.delete(stepId||id)})
  }

  async restore(id:string,step:string=''):Promise<void> {
    const event=activeEvent(this.data,id,step||null)
    if (!event || !this.repo) return
    const priorLen=this.repo.state.messages.length
    const priorLast=this.repo.state.messages[priorLen-1] ?? ''
    const a=action(this.data,'REOPEN','已恢复到待办',id,'TASK_REOPENED')
    try {
      const fixed=await this.repo.priorFixed(event.operationId,id)
      if (await this.commit(a,(state:State,cmd:Action)=>reopen(state,cmd,id,step||null,fixed),false)) {
        const msgs=this.repo.state.messages
        const last=msgs[msgs.length-1] ?? ''
        const note=last.includes('前置进度') && (msgs.length!==priorLen || last!==priorLast)?last:''
        this.notify(note?'已恢复到待办 · '+note:'已恢复到待办')
      }
    } catch (e) { this.failure(e as Error) }
  }

  confirm(title:string,message:string,button:string,perform:()=>void):void {
    this.ui?.showAlertDialog({title:title,message:message,
      primaryButton:{value:'返回',action:()=>{}},
      secondaryButton:{value:button,fontColor:$r('app.color.danger_text'),action:perform}})
  }

  remove(id:string,remove:boolean):void {
    const i=this.item(id)
    if (!i) return
    this.confirm(remove?'删除「'+i.title+'」？':'取消这项安排？','今后的执行时段和相关提醒将一并移除。完成记录仍会保留。',
      remove?'删除':'取消安排',()=>{
        const a=action(this.data,remove?'DELETE':'CANCEL',remove?'已删除事项':'已取消安排',id)
        this.commit(a,(state:State)=>cancel(state,id,a.at,remove)).then((ok:boolean)=>{
          if (ok) {this.showQuick=false;this.path.clear()}
        })
      })
  }

  removeMany(ids:string[],remove:boolean,done?:()=>void):void {
    const seen=new Set<string>()
    const targets:Item[]=[]
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      const i=this.item(id)
      if (!i || (remove && this.data.deleted[id]) || (!remove && !['PENDING','IN_PROGRESS'].includes(i.status))) continue
      targets.push(i)
    }
    if (!targets.length) return
    const one=targets.length===1
    const title=one?(remove?'删除「'+targets[0].title+'」？':'取消「'+targets[0].title+'」？'):
      (remove?'删除选中的 '+targets.length+' 项日程？':'取消选中的 '+targets.length+' 项安排？')
    const message=one?'今后的执行时段和相关提醒将一并移除。完成记录仍会保留。':
      '所选日程今后的执行时段和相关提醒将一并移除。完成记录仍会保留。'
    const button=one?(remove?'删除':'取消安排'):(remove?'删除 '+targets.length+' 项':'取消 '+targets.length+' 项')
    const label=one?(remove?'已删除事项':'已取消安排'):
      (remove?'已删除 '+targets.length+' 项日程':'已取消 '+targets.length+' 项安排')
    const targetIds=targets.map((i:Item)=>i.id)
    this.confirm(title,message,button,()=>{
      const a=action(this.data,remove?'DELETE':'CANCEL',label,one?targetIds[0]:'')
      this.commit(a,(state:State)=>{cancelMany(state,targetIds,a.at,remove)}).then((ok:boolean)=>{
        if (ok && done) done()
      })
    })
  }
}
