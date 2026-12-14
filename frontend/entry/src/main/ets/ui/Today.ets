import { includeDeparting } from '../domain/Transitions'
import { Model } from '../app/Model'
import { pendingItems, incompleteSummary, timeHint } from '../domain/Pending'
import { Block, Item } from '../domain/Contracts'
import { hm, ms, minuteOf, at } from '../domain/Time'
import { title, timeLabel, duration, locationOf, TaskRow, TimelineNote } from '../domain/Views'
import {
  FILL, RootHeading, BG, CARD, SUB, TEXT, INK, BLUE, TINT, DANGER, Glyph, IconButton, SectionTitle,
  Empty, CircleAction, Metric, MenuLine
} from './Kit'

@ComponentV2
export struct Today {
  @Require @Param vm:Model
  @Require @Param beginImport:()=>void
  @Computed
  get untimed():Item[] {return pendingItems(this.vm.schedule,this.vm.data.options.hiddenPending)}
  @Local scrollY:number=0
  private scroll:Scroller=new Scroller()
  @Local pressed:boolean=false

  @Computed
  get timeline():Block[] {
    return includeDeparting(this.vm.day.blocks,this.vm.leaving.filter(x=>x.date===this.vm.day.day).flatMap(x=>x.blocks),
      (b:Block)=>b.id)
  }

  @Builder
  header() {
    RootHeading({text:this.vm.selected && this.vm.selected!==this.vm.today?'日程':'今日',
      subtitle:this.vm.day.heading,showDate:true,shrink:Math.min(12,this.scrollY/6),
      trailing:this.vm.selected && this.vm.selected!==this.vm.today?'回到今天':'',
      reset:()=>{this.vm.selected=''},pick:()=>{
        this.getUIContext().showDatePickerDialog({selected:new Date(at(this.vm.day.day,720,this.vm.zone)),
          onAccept:(v:DatePickerResult)=>{
            this.vm.selected=String(v.year)+'-'+String((v.month as number)+1).padStart(2,'0')+'-'+String(v.day).padStart(2,'0')
          }})
      }}) {
        IconButton({icon:$r('app.media.ic_search'),label:'查找任务',press:()=>{
          this.vm.search='';this.vm.courseFilter='';this.vm.showSearch=true;this.vm.filter=0;this.vm.select(1)
        }})
        Stack({alignContent:Alignment.TopEnd}) {
          IconButton({icon:$r('app.media.ic_bell'),label:this.vm.unreadAlert?'提醒中心，有未读提醒':'提醒中心',press:()=>this.vm.go('reminders')})
          if (this.vm.unreadAlert) {
            Circle({width:8,height:8}).fill(DANGER).margin({top:9,right:9}).hitTestBehavior(HitTestMode.None)
          }
        }
    }
  }

  @Builder
  hero(b:Block|undefined) {
    Stack({alignContent:Alignment.TopEnd}) {
      Image($r('app.media.campus')).width('40%').height(96).objectFit(ImageFit.Contain)
        .opacity($r('app.float.campus_alpha')).margin({right:-3,top:6}).accessibilityLevel('no').hitTestBehavior(HitTestMode.None)
        .geometryTransition(b && this.vm.motion(1)?'feature-'+b.itemId:'')
      Column({space:10}) {
        Row({space:7}) {
          Glyph({icon:$r('app.media.ic_layers'),tint:INK,px:20})
          Text(b && ms(b.startAt)<=this.vm.now?'正在进行':'接下来').fontSize(17).fontColor(TEXT).fontWeight(FontWeight.Bold)
        }
        if (b) {
          Text(title(this.vm.schedule,b)).fontSize(23).minFontSize(17).maxFontSize(23).fontColor(TEXT)
            .fontWeight(FontWeight.Bold).width('60%').maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
          Row({space:5}) {
            Glyph({icon:$r('app.media.ic_clock'),px:15,tint:SUB})
            Text(timeLabel(b,this.vm.zone)).fontSize(14).fontColor(SUB)
          }
          Row({space:5}) {
            if (locationOf(this.vm.schedule,b)) {
              Glyph({icon:$r('app.media.ic_pin'),px:15,tint:SUB})
              Text(locationOf(this.vm.schedule,b)).fontSize(14).fontColor(SUB).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
                .layoutWeight(1)
            } else {
              Blank()
            }
            Text(this.vm.day.countdown).fontSize(15).fontColor(INK).fontWeight(FontWeight.Bold)
          }.width('100%')
        } else {
          Text(this.vm.day.blocks.length?'日程已结束':this.vm.day.untimed.length?'还有待定日程':'暂无已定时段').width('60%').maxLines(2).fontSize(22).fontColor(TEXT).fontWeight(FontWeight.Bold).margin({top:9})
          Text(this.vm.day.available>0?'还可安排 '+duration(this.vm.day.available):'当前没有可用的学习时段')
            .fontSize(14).fontColor(SUB).margin({top:4})
        }
      }.padding(18).alignItems(HorizontalAlign.Start).width('100%')
    }.width('100%').borderRadius(24).clip(true)
    .linearGradient({angle:38,colors:[[$r('app.color.ice'),0],[$r('app.color.frost'),0.52],[$r('app.color.sky'),1]]})
    .scale({x:this.pressed?0.978:1,y:this.pressed?0.978:1})
    .animation({duration:this.vm.motion(this.pressed?100:220),curve:Curve.EaseOut})
    .onTouch((e:TouchEvent)=>{this.pressed=e.type===TouchType.Down})
    .onClick(()=>{
      if (b) this.vm.go('detail',b.itemId,b.id)
      else {this.vm.focusDay=this.vm.day.day;this.vm.select(2)}
    })
  }

  @Builder
  note(row:TimelineNote) {
    Row({space:6}) {
      Glyph({icon:row.start?$r('app.media.ic_plus'):$r('app.media.ic_layers'),px:14,tint:INK})
      Text(row.text).fontSize(13).fontColor(INK)
    }.width('100%').padding({left:64}).constraintSize({minHeight:48}).onClick(()=>{
      if (row.start && row.end) {
        this.vm.quickStart=row.start
        this.vm.quickEnd=row.end
        this.vm.quickSlot=''
        this.vm.showQuick=true
      } else {
        this.vm.focusDay=this.vm.day.day
        this.vm.single=true
        this.vm.select(2)
      }
    }).accessibilityGroup(true)
  }

  @Builder
  importButton() {
    Row({space:13}) {
      Image($r('app.media.spark')).width(37).height(37).accessibilityLevel('no')
      Column({space:4}) {
        Text('AI 导入').fontSize(18).fontColor(TEXT).fontWeight(FontWeight.Bold)
        Text(this.vm.drafts.length?'有 '+this.vm.drafts.length+' 份草稿可继续':'添加截图或文字，智能生成任务')
          .fontSize(13).fontColor(SUB)
      }.alignItems(HorizontalAlign.Start).layoutWeight(1)
      Glyph({icon:$r('app.media.ic_next'),tint:INK,px:20})
    }.width('100%').padding({left:20,right:16,top:14,bottom:14}).borderRadius(20)
    .border({width:1,color:$r('app.color.banner_stroke')})
    .linearGradient({angle:106,colors:[[$r('app.color.frost'),0],[$r('app.color.tint'),0.65],[$r('app.color.sky'),1]]})
    .shadow({radius:16,offsetY:3,color:'#100459EC'}).onClick(()=>this.beginImport()).accessibilityGroup(true)
    .accessibilityText('AI 导入，添加截图或文字')
  }

  build() {
    Column() {
      this.header()
      Scroll(this.scroll) {
        Column() {
          ForEach([this.vm.day.upcoming?.id ?? 'empty'],(id:string)=>{
            this.hero(this.vm.day.upcoming)
          },(id:string)=>id+'-'+this.vm.day.upcoming?.revision+'-'+this.vm.schedule.revision)
          Row() {
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.day.blocks.length+this.vm.day.untimed.length),caption:this.vm.day.day===this.vm.today?'今日事项':'当天事项',px:19}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.day.pending),caption:'待完成',px:19}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:String(this.vm.day.done),caption:'已完成',px:19}).layoutWeight(1)
            Metric({animate:!!this.vm.motion(1),value:duration(this.vm.day.available),caption:'可用时间',px:18}).layoutWeight(1)
          }.width('100%').padding({top:17,bottom:24})
          SectionTitle({title:this.vm.day.day===this.vm.today?'今天的安排':'当天安排',trailing:'共 '+(this.vm.day.blocks.length+this.vm.day.untimed.length)+' 项',press:()=>{
            this.vm.focusDay=this.vm.day.day;this.vm.select(2)
          }}).margin({bottom:10})
          if (this.untimed.length && this.vm.day.day===this.vm.today) {
            MenuLine({title:'信息待定',icon:$r('app.media.ic_clock'),detail:incompleteSummary(this.untimed),
              badge:this.untimed.length+' 项',press:()=>this.vm.go('untimed')})
              .backgroundColor(TINT).borderRadius(16).margin({bottom:10})
          }
          ForEach(this.vm.day.untimed,(i:Item)=>{
            MenuLine({title:i.title,detail:i.pendingTime?timeHint(i.pendingTime):'上课时间待定',
              icon:i.kind==='COURSE'?$r('app.media.ic_cap'):$r('app.media.ic_clock'),press:()=>this.vm.go('detail',i.id)})
              .backgroundColor(CARD).borderRadius(16).margin({bottom:8})
          },(i:Item)=>i.id+'-'+i.revision)
          if (!this.timeline.length && !this.vm.day.untimed.length && (!this.untimed.length || this.vm.day.day!==this.vm.today)) {
            Empty({title:'这一天还没有日程',info:'从下方导入课程或通知，也可以在课表中点选时间直接添加。'})
              .backgroundColor(CARD).borderRadius(18)
          }
          ForEach(this.timeline,(b:Block)=>{
            ForEach(this.vm.day.notes.filter(n=>n.slot===b.id),(n:TimelineNote)=>{this.note(n)},
              (n:TimelineNote)=>n.slot+'-'+n.start+'-'+n.text)
            TimelineRow({vm:this.vm,slot:b})
          },(b:Block)=>b.id+'-'+b.revision+'-'+title(this.vm.schedule,b)+'-'+locationOf(this.vm.schedule,b))
          if (this.vm.day.need.length) {
            SectionTitle({title:'需要关注',trailing:'查看任务',press:()=>this.vm.select(1)}).margin({top:24,bottom:12})
            ForEach(this.vm.day.need.slice(0,4),(r:TaskRow)=>{
              Row() {
                CircleAction({vm:this.vm,item:r.item})
                Text(r.item.title).fontSize(16).fontColor(TEXT).layoutWeight(1).maxLines(2)
                Text(this.vm.data.missed[r.item.id]>=2?'核对进度':r.risk || '待排 '+duration(r.missing)).fontSize(13).fontColor(r.risk?DANGER:SUB)
              }.width('100%').backgroundColor(CARD).borderRadius(18).padding({right:14,top:6,bottom:6}).margin({bottom:8}).onClick(()=>this.vm.go('detail',r.item.id))
            },(r:TaskRow)=>r.item.id+'-'+r.item.revision+'-'+r.risk+'-'+r.missing)
          }
          if (this.vm.data.lastPlan && (this.vm.data.lastPlan.operations.length || this.vm.data.lastPlan.unscheduled.length)) {
            Text('最近一次规划 · '+(this.vm.data.lastPlan?.explanation ?? '')).fontSize(14).fontColor(SUB).padding(16).width('100%').backgroundColor(TINT)
              .borderRadius(16).onClick(()=>this.vm.go('plan')).margin({top:18})
          }
        }.alignItems(HorizontalAlign.Start).width('100%').padding({left:20,right:20,bottom:20})
      }.layoutWeight(1).width('100%').align(Alignment.Top).scrollBar(BarState.Off)
      .onDidScroll(()=>{this.scrollY=Math.max(0,Math.min(75,this.scroll.currentOffset().yOffset))})
      Column() {this.importButton()}.padding({left:20,right:20,top:6,bottom:12})
    }.width('100%').height('100%').backgroundColor(BG)
  }
}

@ComponentV2
struct TimelineRow {
  @Require @Param vm:Model
  @Require @Param slot:Block
  @Local lineHeight:number=76
  build() {
    Row({space:4}) {
      Text(hm(minuteOf(ms(this.slot.startAt),this.vm.zone))).fontSize(13).fontColor(SUB).width(43).maxLines(1).minFontSize(10).maxFontSize(13).maxFontScale(1.35)
      Stack() {
        Column().width(1.2).height(this.lineHeight).backgroundColor(this.slot.id===this.vm.day.upcoming?.id?FILL:$r('app.color.divider'))
        Circle({width:9,height:9}).fill(CARD).stroke(this.slot.id===this.vm.day.upcoming?.id?BLUE:$r('app.color.secondary'))
          .strokeWidth(1.8)
      }.width(13).margin({right:4})
      Row({space:8}) {
        Glyph({icon:this.slot.source==='COURSE'?$r('app.media.ic_cap'):this.slot.mobility==='IMMUTABLE'?$r('app.media.ic_group'):$r('app.media.ic_note'),
          tint:this.slot.id===this.vm.day.upcoming?.id?BLUE:SUB,px:19})
        Column({space:5}) {
          Text(title(this.vm.schedule,this.slot)).fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
          Text([timeLabel(this.slot,this.vm.zone),locationOf(this.vm.schedule,this.slot)].filter((v:string)=>v.length>0).join(' · '))
            .fontSize(12).fontColor(SUB).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        if (this.slot.source!=='COURSE' && this.vm.item(this.slot.itemId)) {
          CircleAction({vm:this.vm,item:this.vm.item(this.slot.itemId)!,stepId:this.slot.stepId ?? '',done:this.slot.status==='COMPLETED'})
        } else {
          IconButton({icon:$r('app.media.ic_calendar'),tint:INK,px:19,label:'在课表定位',press:()=>this.vm.locate(this.slot)})
        }
      }.layoutWeight(1).constraintSize({minHeight:64}).padding({left:12,top:6,bottom:6})
      .onAreaChange((_:Area,rect:Area)=>{
        const height=Number(rect.height)+12
        if(height>12 && Math.abs(height-this.lineHeight)>0.5)this.lineHeight=height
      })
      .borderRadius(16).backgroundColor(this.slot.id===this.vm.day.upcoming?.id?$r('app.color.ice'):CARD)
      .onClick(()=>this.vm.go('detail',this.slot.itemId,this.slot.id))
    }.width('100%').transition(TransitionEffect.OPACITY.combine(TransitionEffect.translate({y:-9}))
      .animation({duration:this.vm.motion(260),curve:Curve.EaseOut}))
  }
}
