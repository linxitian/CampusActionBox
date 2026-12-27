import { setActual, eraseHistory } from '../domain/Lifecycle'
import { ImportFlow } from '../app/ImportFlow'
import { workItems, planSummary } from '../domain/Dialogue'
import { numberField } from '../domain/Editor'
import { Model, Route, action } from '../app/Model'
import { title, dateTime, dayTitle, reasonText, duration, md } from '../domain/Views'
import { dateKey, at, hm, minuteOf, DAY } from '../domain/Time'
import { changeCard, ChangeCard, ChangeLine, lastAdjustment } from '../domain/ChangeView'
import { PlanDay, planDays, pendingWork, blockInfo, scheduledMinutes, dependencyText } from '../domain/PlanView'
import { Completion, State } from '../domain/State'
import { Block, Item, Unscheduled } from '../domain/Contracts'
import { availableMinutes } from '../domain/Availability'
import { Trend } from './Profile'
import { BG, CARD, TEXT, SUB, INK, TINT, DANGER, PageBar, MenuLine, IconButton, Glyph, Empty, Metric, SectionTitle, MainButton, EntryField } from './Kit'

@ComponentV2
export struct History {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Local q:string=''
  @Local month:boolean=false
  @Local course:string=''
  @Local showSteps:boolean=false
  @Local day:string=''
  @Local editing:string=''
  @Local minutes:string=''
  @Local busy:boolean=false
  @Local problem:string=''
  @Local visibleCount:number=30
  aboutToAppear():void {
    this.month=this.route.id==='month'
    this.showSteps=this.route.id==='steps'
  }

  @Computed
  get events():Completion[] {
    return this.vm.data.completions.filter(e=>{
      const item=this.vm.item(e.itemId)
      return !e.revokedAt && (this.showSteps || !e.stepId) &&
        (!this.course || item?.relatedCourseId===this.course) &&
        (!this.day || dateKey(e.completedAt,this.vm.zone)===this.day) &&
        (!this.q || (this.label(e)+' '+(item?.title ?? '')+' '+dateKey(e.completedAt,this.vm.zone)).toLowerCase().includes(this.q.toLowerCase()))
    }).sort((a:Completion,b:Completion)=>b.completedAt-a.completedAt)
  }
  @Computed
  get days():string[] {
    return Array.from(new Set<string>(this.visible.map(e=>dateKey(e.completedAt,this.vm.zone))))
  }
  @Computed
  get visible():Completion[] {return this.events.slice(0,this.visibleCount)}
  @Computed
  get recorded():number {
    return this.events.filter(e=>e.actualMinutes!==null).reduce((sum:number,e:Completion)=>sum+(e.actualMinutes ?? 0),0)
  }
  editRecord(e:Completion):void {
    this.editing=this.editing===e.id?'':e.id
    this.problem=''
    this.minutes=e.actualMinutes?String(e.actualMinutes):''
  }
  async saveMinutes(e:Completion):Promise<void> {
    if (this.busy)return
    this.problem=''
    this.busy=true
    try {
      const value=this.minutes.trim()?numberField(this.minutes,1,525600,'实际用时'):null
      if (e.actualMinutes===value){this.editing='';return}
      const cmd=action(this.vm.data,'ACTUAL',value?'已记录实际用时':'已清除实际用时',e.itemId)
      if (await this.vm.commit(cmd,(s:State)=>setActual(s,e.id,value),false)) {
        this.editing=''
        this.vm.notify(cmd.description)
      }
    } catch (err) {this.problem=(err as Error).message}
    finally {this.busy=false}
  }
  forget(e:Completion):void {
    this.vm.confirm('删除「'+this.label(e)+'」的完成记录？','将同时移除这项内容及其步骤的完成记录，更新统计。此操作无法撤销。','删除记录',()=>{
      const cmd=action(this.vm.data,'REMOVE_HISTORY','已删除完成记录',e.itemId)
      this.vm.commit(cmd,(s:State)=>eraseHistory(s,e.itemId,cmd.at),false).then((ok:boolean)=>{
        if(ok){this.editing='';this.vm.notify(cmd.description)}
      })
    })
  }
  options(): SelectOption[] {
    const labels: SelectOption[] = [{value:'所有课程'}]
    for (const i of this.vm.schedule.items.filter(i=>i.kind==='COURSE')) {
      labels.push({value:i.title})
    }
    return labels
  }
  label(e:Completion):string {
    const step=this.vm.schedule.steps.find(x=>x.id===e.stepId)
    return step?'步骤 · '+step.title:this.vm.item(e.itemId)?.title ?? '已移除的内容'
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:'完成记录',actionText:this.month?'看本周':'看月趋势',action:()=>{this.month=!this.month}})
      Scroll() {
        Column({space:15}) {
          Row() {
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.all),caption:'累计完成'}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.week),caption:'本周完成'}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.month),caption:'本月完成'}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.steps),caption:'完成步骤'}).layoutWeight(1)
          }.width('100%').padding(14).backgroundColor(CARD).borderRadius(18)
          Trend({vm:this.vm,period:this.month?30:7})
          Search({value:this.q,placeholder:'搜索名称或日期，如 12-15'}).height(48).fontColor(TEXT).backgroundColor(CARD)
          .onChange((v:string)=>{this.q=v})
          Row({space:8}) {
            Text('显示步骤').fontSize(14).fontColor(TEXT).layoutWeight(1)
            Toggle({type:ToggleType.Switch,isOn:this.showSteps}).width(36).height(20)
              .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('显示已完成的步骤').onChange((v:boolean)=>{this.showSteps=v})
          }.width('100%').constraintSize({minHeight:48}).padding({left:12,right:12})
          Row({space:10}) {
            Button(this.day?md(this.day)+' ×':'按日期').height(48).fontSize(13)
              .fontColor(this.day?INK:TEXT).backgroundColor(this.day?TINT:CARD)
              .onClick(()=>{
                if (this.day) {this.day='';return}
                this.getUIContext().showDatePickerDialog({
                  selected:new Date(at(dateKey(this.vm.now,this.vm.zone),720,this.vm.zone)),
                  onAccept:(v:DatePickerResult)=>{
                    this.day=String(v.year)+'-'+String((v.month as number)+1).padStart(2,'0')+'-'+String(v.day).padStart(2,'0')
                  }
                })
              })
            Select(this.options()).layoutWeight(1)
              .accessibilityText('筛选课程，'+(this.vm.item(this.course)?.title || '所有课程')).height(48).value(this.vm.item(this.course)?.title||'所有课程')
            .onSelect((n:number)=>{this.course=this.vm.schedule.items.filter(i=>i.kind==='COURSE')[n-1]?.id ?? ''})
          }.width('100%')
          if (this.recorded>0) {
            Text('当前筛选中已记录用时合计 '+duration(this.recorded)).fontSize(14).fontColor(SUB).width('100%')
          }
          if (!this.days.length) {
            Empty({title:'暂无匹配的记录',info:'完成事项后会按日期归组。',icon:$r('app.media.ic_check')})
          }
          ForEach(this.days,(d:string)=>{
            Column({space:4}) {
              Text(dayTitle(d)).fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%').padding(14)
              ForEach(this.visible.filter(e=>dateKey(e.completedAt,this.vm.zone)===d),(e:Completion)=>{
                Row({space:10}) {
                  Glyph({icon:$r('app.media.ic_check'),tint:INK,px:18})
                  Column({space:4}) {
                    Text(this.label(e)).fontColor(TEXT).fontSize(16)
                    Text(hm(minuteOf(e.completedAt,this.vm.zone))+(e.actualMinutes?'  ·  实际用时 '+duration(e.actualMinutes):''))
                      .fontSize(13).fontColor(SUB)
                  }.alignItems(HorizontalAlign.Start).layoutWeight(1).constraintSize({minHeight:48}).onClick(()=>this.vm.go('detail',e.itemId))
                  IconButton({icon:$r('app.media.ic_edit'),label:'管理完成记录',tint:INK,px:17,press:()=>this.editRecord(e)})
                  IconButton({icon:$r('app.media.ic_undo'),label:'恢复',tint:INK,px:18,press:()=>this.vm.restore(e.itemId,e.stepId ?? '')})
                }.width('100%').padding({left:14,right:6,bottom:8})
                if (this.editing===e.id) {
                  Column({space:10}) {
                    EntryField({label:'实际用时（分钟）',value:this.minutes,numeric:true,hint:'留空可清除，计划用时保持不变',
                      change:(v:string)=>{this.minutes=v}})
                    Text('可记录整项或分别记录步骤，两者不会重复计入。').fontSize(13).fontColor(SUB).width('100%')
                    if(this.problem){ Text(this.problem).fontSize(13).fontColor(DANGER) }
                    Row() {
                      if (!e.stepId) {
                        Button('删除记录').height(48).fontSize(14).fontColor(DANGER).backgroundColor(Color.Transparent)
                          .onClick(()=>this.forget(e))
                      }
                      Blank()
                      Button('保存用时').height(48).fontSize(14).fontColor(INK).backgroundColor(TINT).onClick(()=>this.saveMinutes(e))
                    }.width('100%')
                  }.padding({left:14,right:14,bottom:14}).width('100%').enabled(!this.busy)
                }
              },(e:Completion)=>e.id+'-'+e.actualMinutes)
            }.borderRadius(18).backgroundColor(CARD).width('100%')
          },(d:string)=>d+'-'+this.visible.filter(v=>dateKey(v.completedAt,this.vm.zone)===d).map(v=>v.id+'-'+v.actualMinutes).join('/'))
          if(this.visibleCount<this.events.length) {
            Button('显示更多记录').fontColor(INK).backgroundColor(TINT).height(48)
              .onClick(()=>{this.visibleCount+=30})
          }
          MenuLine({title:'规划与变更记录',icon:$r('app.media.ic_layers'),press:()=>this.vm.go('changes')})
            .backgroundColor(CARD).borderRadius(18)
        }.padding({left:20,right:20,bottom:32}).width('100%')
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
    }.width('100%').height('100%').backgroundColor(BG)
  }
}

@ComponentV2
export struct Plan {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Require @Param flow:ImportFlow
  @Event propose:(ids:string[],text:string)=>void=()=>{}
  @Local included:string[]=[]
  @Local wish:string=''
  @Local choose:boolean=false
  @Computed
  get candidates():Item[] {return workItems(this.vm.data).filter(i=>!this.route.id || i.id===this.route.id)}
  @Computed
  get options():Item[] {
    return this.candidates.filter(i=>i.pendingTime && i.pendingTime.startMinute===null &&
      !this.vm.data.options.hiddenPending?.includes(i.id))
  }
  @Computed
  get readyCount():number {return this.candidates.filter(i=>!i.pendingTime).length}
  toggle(id:string):void {
    this.included=this.included.includes(id)?this.included.filter(v=>v!==id):this.included.concat([id])
  }
  @Builder
  assistant() {
    Column({space:10}) {
      Row({space:8}) {
        Image($r('app.media.spark')).width(28).height(28)
        Text('AI 自动规划').fontSize(18).fontColor(TEXT).fontWeight(FontWeight.Bold).layoutWeight(1)
        Text((this.readyCount+this.included.length)+' 项参与').fontSize(13).fontColor(INK)
      }.width('100%')
      Text(this.route.id?'仅规划这项任务。保留其他日程，按步骤先后安排时间，先预览再应用。':
        '自动拆解任务并估时，保留已有步骤。按先后顺序避开课程、休息和已确定的安排，先预览再应用。')
        .fontColor(SUB).fontSize(14).lineHeight(21).width('100%')
      if (this.options.length) {
        Row() {
          Text('选择时间未定的任务').layoutWeight(1).fontColor(INK).fontSize(15)
          Text(this.included.length+' / '+this.options.length).fontSize(13).fontColor(SUB)
          Glyph({icon:$r('app.media.ic_next'),tint:SUB,px:16}).rotate({angle:this.choose?90:0})
        }.constraintSize({minHeight:48}).width('100%').onClick(()=>{this.choose=!this.choose})
        if(this.choose || !this.readyCount) {
          ForEach(this.options,(i:Item)=>{
            Row({space:10}) {
              Text(i.title).fontSize(15).fontColor(TEXT).maxLines(2).layoutWeight(1)
              if(i.estimatedMinutes) {Text(duration(i.estimatedMinutes)).fontSize(13).fontColor(SUB)}
              Checkbox().width(24).height(24).responseRegion({x:-12,y:-12,width:48,height:48}).accessibilityText('将'+i.title+'纳入本次规划').select(this.included.includes(i.id)).onChange((v:boolean)=>{
                if(v!==this.included.includes(i.id))this.toggle(i.id)
              })
            }.width('100%').constraintSize({minHeight:48})
          },(i:Item)=>i.id+'-'+i.revision)
        }
      }
      EntryField({label:'本次要求（可选）',hint:'例如 今天晚上休息，优先写报告',value:this.wish,
        change:(v:string)=>{this.wish=v}})
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }
  @Computed
  get period():number {return this.vm.data.lastPlan?.horizonDays ?? 7}
  @Computed
  get days():PlanDay[] {return planDays(this.vm.schedule,this.vm.now,this.vm.now+this.period*DAY,this.route.id)}
  @Computed
  get free():number {
    const end=this.vm.now+this.period*DAY
    return this.route.id?scheduledMinutes(this.days,this.vm.now,end):availableMinutes(this.vm.schedule,this.vm.now,end)
  }
  @Computed
  get pending():Unscheduled[] {return pendingWork(this.vm.data,this.vm.now,this.route.id)}
  @Computed
  get recent():ChangeCard|undefined {return lastAdjustment(this.vm.changes,this.vm.schedule,this.route.id)}

  dateKeyFor(day:PlanDay):string {
    return day.date+'-'+JSON.stringify(day.blocks.map(b=>[b.id,b.revision,title(this.vm.schedule,b),blockInfo(this.vm.schedule,b)]))
  }

  undoRecent():void {
    const card=this.recent
    if(!card || !card.canUndo)return
    const id=card.change.id
    if(card.multiple || card.change.type==='IMPORT') {
      this.vm.confirm('撤销整次变更？',card.description+'。这会一并撤销本次操作中的全部修改。','撤销整次变更',()=>this.vm.undo(id))
    } else this.vm.undo(id)
  }

  @Builder
  adjustment() {
    Column({space:10}) {
      Row() {
        Text('最近调整').fontSize(18).fontColor(TEXT).fontWeight(FontWeight.Bold).layoutWeight(1)
        if(this.recent?.canUndo) {
          Button('撤销这次调整').fontSize(14).fontColor(INK).backgroundColor(TINT).height(48)
            .onClick(()=>this.undoRecent())
        }
      }.width('100%')
      ForEach(this.recent?.lines.slice(0,3) ?? [],(row:ChangeLine)=>{
        Text(row.label).fontSize(14).fontColor(TEXT).width('100%')
      },(row:ChangeLine)=>this.recent?.change.id+'-'+row.key)
      if((this.recent?.lines.length ?? 0)>3) {
        Button('查看完整变更').fontSize(14).fontColor(INK).backgroundColor(TINT).height(48)
          .onClick(()=>this.vm.go('changes',this.recent?.change.id ?? ''))
      }
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:'时间规划',actionText:'变更记录',action:()=>this.vm.go('changes','',this.route.id)})
      Scroll() {
        Column({space:16}) {
          Column({space:14}) {
            if(this.route.id) {Text(this.vm.item(this.route.id)?.title ?? '').fontSize(19).fontWeight(FontWeight.Bold).width('100%').fontColor(TEXT)}
            SectionTitle({title:'未来 '+this.period+' 天',trailing:'查看偏好',press:()=>this.vm.go('settings','schedule')})
            Row() {
              Metric({animate:!!this.vm.motion(1),value:duration(this.free),caption:this.route.id?'已安排时长':'可用时间',px:17}).layoutWeight(1)
              Metric({animate:!!this.vm.motion(1),value:String(this.days.reduce((n:number,d:PlanDay)=>n+d.blocks.length,0)),caption:'日程时段',px:17}).layoutWeight(1)
              Metric({animate:!!this.vm.motion(1),value:duration(this.pending.reduce((n:number,v:Unscheduled)=>n+v.remainingMinutes,0)),caption:'待安排',px:17})
                .layoutWeight(1)
            }.width('100%')
            Text('每日最多 '+duration(this.vm.schedule.preferences.maxDailyTaskMinutes)+'，任务之间休息 '+
              this.vm.schedule.preferences.breakMinutes+' 分钟。').fontSize(14).fontColor(SUB).width('100%')
          }.backgroundColor(TINT).width('100%').borderRadius(20).padding(16)
          if(this.options.length || this.readyCount) {this.assistant()}
          if (!this.route.id && this.vm.data.lastPlan) {
            Text(planSummary(this.vm.data.lastPlan)).fontColor(INK).fontSize(15).width('100%')
            Text(this.vm.data.lastPlan?.explanation ?? '').fontColor(TEXT).fontSize(15).width('100%')
            ForEach(this.vm.data.lastPlan?.warnings ?? [],(w:string)=>{Text(w).fontColor(DANGER).fontSize(14)})
          }
          if(this.pending.length) {
            SectionTitle({title:'待安排',small:true})
            Column() {
              ForEach(this.pending,(v:Unscheduled)=>{
                MenuLine({title:this.vm.schedule.steps.find(x=>x.id===v.stepId)?.title ?? this.vm.item(v.itemId)?.title ?? '',detail:[v.remainingMinutes?duration(v.remainingMinutes):'',reasonText(v.reason),dependencyText(this.vm.schedule,v.stepId)].filter(Boolean).join(' · '),
                  icon:$r('app.media.ic_clock'),press:()=>this.vm.go('detail',v.itemId)})
              },(v:Unscheduled)=>v.itemId+'-'+v.stepId+'-'+v.remainingMinutes+'-'+v.reason)
            }.width('100%').backgroundColor(CARD).borderRadius(18)
          }
          SectionTitle({title:'安排结果',small:true})
          if (!this.days.length) { Empty({title:'未来 '+this.period+' 天还没有安排'}) }
          ForEach(this.days,(day:PlanDay)=>{
            Column({space:8}) {
              Text(dayTitle(day.date)).fontColor(SUB).fontSize(15).fontWeight(FontWeight.Medium).width('100%')
              Column() {
                ForEach(day.blocks,(b:Block)=>{
                  MenuLine({title:title(this.vm.schedule,b),detail:blockInfo(this.vm.schedule,b),
                    icon:$r('app.media.ic_calendar'),press:()=>this.vm.locate(b,b.itemId)})
                },(b:Block)=>b.id+'-'+b.revision+'-'+title(this.vm.schedule,b)+'-'+blockInfo(this.vm.schedule,b))
              }.width('100%').backgroundColor(CARD).borderRadius(16)
            }.width('100%')
          },(day:PlanDay)=>this.dateKeyFor(day))
          if(this.recent) {this.adjustment()}
        }.width('100%').padding({left:20,right:20,bottom:24})
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      if (this.options.length || this.readyCount) {
        MainButton({label:this.flow.busyLabel || '生成规划预览',loading:!!this.flow.busy,
          active:!!this.readyCount || !!this.included.length,press:()=>this.propose(this.included,this.wish)}).padding(16)
      }
    }.width('100%').height('100%').backgroundColor(BG)
  }
}

@ComponentV2
export struct Changes {
  @Require @Param vm:Model
  @Require @Param route:Route

  @Computed
  get records():ChangeCard[] {
    return this.vm.changes.filter(c=>!this.route.id || c.id===this.route.id)
      .map(c=>changeCard(c,this.vm.schedule,this.route.slot))
      .filter(card=>!this.route.slot || card.lines.length>0)
  }

  revert(card:ChangeCard):void {
    if(this.route.slot && card.multiple) {
      this.vm.confirm('撤销整次变更？','此记录涉及其他日程，撤销将作用于本次操作的全部内容。','一起撤销',()=>this.vm.undo(card.change.id))
    } else this.vm.undo(card.change.id)
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:this.route.id?'变更详情':'变更记录'})
      Scroll() {
        Column({space:12}) {
          if (!this.records.length) {Empty({title:'暂无变更记录'})}
          ForEach(this.records,(card:ChangeCard)=>{
            Column({space:10}) {
              Text(card.description).fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT)
              Text(dateTime(card.change.at,this.vm.zone)+(card.change.undoneBy?'  ·  已撤销':'')).fontSize(13).fontColor(SUB)
              ForEach(card.lines,(row:ChangeLine)=>{
                if(row.itemId && this.vm.item(row.itemId) && !this.vm.data.deleted[row.itemId]) {
                  Text(row.label).fontSize(15).fontColor(INK).width('100%').constraintSize({minHeight:48})
                    .onClick(()=>this.vm.go('detail',row.itemId))
                } else {
                  Text(row.label).fontSize(14).fontColor(SUB).width('100%')
                }
              },(row:ChangeLine)=>row.key)
              ForEach(card.notes,(note:string)=>{
                Text(note).fontSize(14).fontColor(SUB).width('100%')
              },(note:string)=>note)
              if (card.canUndo) {
                Button('撤销这次变更').fontSize(14).height(48).fontColor(INK).backgroundColor(TINT)
                  .onClick(()=>this.revert(card))
              }
            }.alignItems(HorizontalAlign.Start).width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
          },(card:ChangeCard)=>card.change.id+'-'+(card.change.undoneBy ?? ''))
        }.padding({left:20,right:20,bottom:28}).width('100%')
      }.layoutWeight(1).width('100%').align(Alignment.Top)
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
