import { Model, uuid, action } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { State, emptyState, copy, Action } from '../domain/State'
import { Block, Step, Item } from '../domain/Contracts'
import { ms, live, occupied, MINUTE } from '../domain/Time'
import { QuickValues, initialQuick, quickSave, deleteSlot, locateBlock, availableAssignments } from '../domain/CalendarActions'
import { localInput, duration, parseTime, parts } from '../domain/Views'
import { TEXT, INK, TINT, SUB, DANGER, MainButton, EntryField, CircleAction, IconButton, MenuLine } from './Kit'

@ComponentV2
export struct Quick {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local form:QuickValues=initialQuick(emptyState(),'',Date.now(),Date.now()+3600000)
  @Local error:string=''
  @Local base:number=-1
  @Local more:boolean=false
  @Local working:boolean=false
  @Computed
  get block():Block|undefined {
    return this.vm.quickSlot?locateBlock(this.vm.data,this.vm.quickSlot,this.vm.quickStart):undefined
  }
  @Computed
  get item():Item|undefined { return this.vm.item(this.block?.itemId || this.form.assign) }
  @Computed
  get course():boolean {return this.item?.kind==='COURSE'}
  @Computed
  get assignments():Item[] { return availableAssignments(this.vm.data,this.vm.now) }
  @Computed
  get steps():Step[] {return parts(this.vm.schedule,this.form.assign).filter(t=>live(t.status))}
  @Computed
  get lengthLabel():string {
    if(!this.form.slot && !this.form.assign && !this.form.end.trim())
      return this.form.start.trim()?'只标记开始，不占用时长':'时间待定'
    try {
      const length=(parseTime(this.form.end,this.vm.zone)-parseTime(this.form.start,this.vm.zone))/MINUTE
      return length>0?duration(length):'请核对时间'
    } catch(_){return '年-月-日 时:分'}
  }

  @Monitor('vm.data')
  closeIfRemoved():void {
    if (this.form.slot && (!this.block || !occupied(this.block))) this.vm.showQuick=false
  }

  aboutToAppear():void {
    this.base=this.vm.schedule.revision
    try {
      const current=this.block
      this.form=initialQuick(this.vm.data,this.vm.quickSlot,current?ms(current.startAt):this.vm.quickStart,
        current?ms(current.endAt):this.vm.quickEnd)
    } catch (e) {this.error=(e as Error).message}
  }

  update(mutate:(f:QuickValues)=>void):void {
    const next=copy(this.form)
    mutate(next)
    this.form=next
    this.error=''
  }
  shift(start:boolean,delta:number):void {
    try {
      const time=parseTime(start?this.form.start:this.form.end,this.vm.zone)+delta*MINUTE
      this.update((f:QuickValues)=>{
        if (start) f.start=localInput(time,this.vm.zone)
        else f.end=localInput(time,this.vm.zone)
      })
    } catch(e) {this.error=(e as Error).message}
  }
  review():void {
    this.vm.showQuick=false
    if (this.item) this.vm.go('detail',this.item.id,this.form.slot)
  }
  save():void {
    if(this.working)return
    this.working=true
    const a=action(this.vm.data,'QUICK',this.block?'已更新本次安排':this.form.assign?'已加入课表':'已添加安排',this.form.slot)
    a.base=this.base
    this.vm.commit(a,(s:State,cmd:Action)=>quickSave(s,cmd,this.form,this.vm.quickStart,uuid(),uuid()))
      .then((ok:boolean)=>{
        if (ok) this.vm.showQuick=false
        else this.error=this.vm.toast || '内容没有变化'
      }).finally(()=>{this.working=false})
  }
  remove(whole:boolean):void {
    const label=this.course?whole?'删除整个周期':'仅停这一次课':whole?'删除整个事项':'仅移除本次执行时段'
    const run=():void=>{
      const a=action(this.vm.data,'REMOVE_BLOCK',label,this.form.slot)
      a.base=this.base
      this.vm.commit(a,(s:State,cmd:Action)=>deleteSlot(s,cmd,this.form.slot,this.vm.quickStart,whole,uuid()))
        .then((ok:boolean)=>{if(ok) this.vm.showQuick=false;else this.error=this.vm.toast})
    }
    if(whole) this.vm.confirm(label+'？','相关的未来计划和未触发提醒将一并移除。','删除',run)
    else run()
  }
  async askAI():Promise<void> {
    if (!this.form.title.trim()) {this.error='请先填写安排名称';return}
    await this.flow.save()
    this.flow.load()
    const input='请根据已有日程帮我找时间完成「'+this.form.title+'」。'+
      (this.form.due?'截止时间 '+this.form.due+'。':'')+(this.form.location?'地点 '+this.form.location+'。':'')+this.form.text
    this.flow.input(input,[],null)
    this.vm.showQuick=false
    this.vm.go('import')
  }
  choices():SelectOption[] {
    const list:SelectOption[]=[{value:'新增安排'}]
    this.assignments.forEach(i=>{list.push({value:i.title})})
    return list
  }

  @Builder
  timeField(start:boolean) {
    Row({space:4}) {
      EntryField({picker:'stamp',label:start?'开始时间':this.form.slot || this.form.assign?'结束时间':'结束时间（可留空）',value:start?this.form.start:this.form.end,
        change:(v:string)=>this.update((f:QuickValues)=>{
          if(start)f.start=v
          else f.end=v
        })}).layoutWeight(1)
      IconButton({icon:$r('app.media.ic_minus'),label:'减五分钟',base:TINT,tint:INK,px:17,press:()=>this.shift(start,-5)})
        .margin({top:22})
      IconButton({icon:$r('app.media.ic_plus'),label:'加五分钟',base:TINT,tint:INK,px:17,press:()=>this.shift(start,5)})
        .margin({top:22})
    }.width('100%')
  }

  build() {
    Column({space:10}) {
      Row() {
        if (this.item && !this.course && this.block && occupied(this.block)) {
          CircleAction({vm:this.vm,item:this.item,stepId:this.block.stepId || ''})
        }
        Text(this.block?this.course?'调整本次课程':'编辑安排':'新增安排')
          .fontColor(TEXT).fontWeight(FontWeight.Bold).fontSize(23).layoutWeight(1)
        Button('保存').fontSize(16).fontColor(INK).height(48).backgroundColor(Color.Transparent)
          .enabled(!this.working && (!!this.form.title.trim() || !!this.form.assign))
          .accessibilityText('保存安排').onClick(()=>this.save())
        IconButton({icon:$r('app.media.ic_close'),label:'关闭',press:()=>{this.vm.showQuick=false}})
      }.width('100%')
      Scroll() {
        Column({space:14}) {
          if (!this.block && this.assignments.length) {
            Select(this.choices())
              .accessibilityText('安排内容，'+(this.item?.title ?? '新增安排或选择已有待办')).value(this.item?.title ?? '新增安排或选择已有待办')
              .width('100%').height(48).onSelect((i:number)=>this.update((f:QuickValues)=>{
                f.assign=this.assignments[i-1]?.id ?? ''
                f.step=''
              }))
            if (this.steps.length) {
              Select(this.steps.map((x:Step):SelectOption=>{return {value:x.title}}))
                .accessibilityText('安排步骤，'+(this.steps.find(x=>x.id===this.form.step)?.title ?? '未选择')).height(48)
                .value(this.steps.find(x=>x.id===this.form.step)?.title ?? '选择要安排的步骤').width('100%')
                .onSelect((i:number)=>this.update((f:QuickValues)=>{f.step=this.steps[i].id}))
            }
          }
          if (!this.form.assign && !this.course) {
            EntryField({label:'名称',hint:'请输入安排名称',value:this.form.title,
              change:(v:string)=>this.update((f:QuickValues)=>{f.title=v})})
          } else if (this.course) {
            Text(this.form.title).fontSize(17).fontColor(TEXT).width('100%')
          }
          this.timeField(true)
          this.timeField(false)
          if(this.form.assign && this.item?.pendingTime && !this.item?.estimatedMinutes && !this.steps.length) {
            Text('将按所选时段设置预计用时').fontSize(13).fontColor(INK).width('100%')
          }
          Text('时长 '+this.lengthLabel).fontSize(14).fontColor(SUB).width('100%')
          if (!this.form.assign) {
            EntryField({label:'地点',hint:'选填',value:this.form.location,
              change:(v:string)=>this.update((f:QuickValues)=>{f.location=v})})
          }
          if (this.item && !this.course && this.item.kind!=='FIXED') {
            Row() {
              Text('锁定这个时段').fontSize(16).fontColor(TEXT).layoutWeight(1)
              Toggle({type:ToggleType.Switch,isOn:this.form.lock}).width(36).height(20)
                .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('锁定这个时段')
                .onChange((v:boolean)=>this.update((f:QuickValues)=>{f.lock=v}))
            }.width('100%').constraintSize({minHeight:48})
          }
          if (!this.course && !this.form.assign) {
            Text(this.more?'收起更多信息':'提醒、截止与备注').fontSize(15).fontColor(INK).width('100%').constraintSize({minHeight:48})
              .onClick(()=>{this.more=!this.more})
            if(this.more) {
              EntryField({label:'提醒提前分钟（-1 关闭）',hint:'跟随设置',value:this.form.lead,
                change:(v:string)=>this.update((f:QuickValues)=>{f.lead=v})})
              EntryField({picker:'stamp',label:'截止时间（选填）',hint:'年-月-日 时:分',value:this.form.due,
                change:(v:string)=>this.update((f:QuickValues)=>{f.due=v})})
              EntryField({label:'备注',hint:'选填',value:this.form.text,multiline:true,
                change:(v:string)=>this.update((f:QuickValues)=>{f.text=v})})
            }
          }
          if (this.block && this.item) {
            MenuLine({title:this.course?'查看详情与周期设置':'查看完整详情',press:()=>this.review()})
            if (this.item.kind!=='FIXED') {
              MenuLine({title:this.course?'仅停这一次课':'移除本次执行时段',icon:$r('app.media.ic_close'),
                destructive:true,press:()=>this.remove(false)})
            }
            MenuLine({title:this.course?'删除整个周期':'删除整个事项',icon:$r('app.media.ic_trash'),
              destructive:true,press:()=>this.remove(true)})
          } else if (!this.form.assign) {
            MenuLine({title:'让 AI 找时间',detail:'转到导入页核对内容与规划',icon:$r('app.media.ic_layers'),
              press:()=>this.askAI()})
          }
        }.width('100%').padding({bottom:16})
      }.layoutWeight(1).width('100%').scrollBar(BarState.Off).align(Alignment.Top)
      if (this.error) {Text(this.error).fontSize(14).fontColor(DANGER).width('100%')}
      Row({space:10}) {
        MainButton({label:'取消',secondary:true,press:()=>{this.vm.showQuick=false}}).layoutWeight(1)
        MainButton({label:'保存',active:!!this.form.title.trim() || !!this.form.assign,loading:this.working,press:()=>this.save()})
          .layoutWeight(1)
      }.width('100%')
    }.height('100%').width('100%').padding({left:20,right:20,top:4,bottom:25})
  }
}
