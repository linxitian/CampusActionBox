import { State, Action } from '../domain/State'
import { moveSlot } from '../domain/CalendarActions'
import { Model, action, uuid } from '../app/Model'
import { pendingItems, pendingOnDay, PointGroup, pointGroups, StartPoint, incompleteSummary } from '../domain/Pending'
import { Item, Period } from '../domain/Contracts'
import { ms, at, hm, minuteOf, inDay, weekday, MINUTE } from '../domain/Time'
import { DAYS, md, Cell, weekDates, teachingWeek, layout, calendarColors, timeLabel, title, locationOf } from '../domain/Views'
import { FILL, RootHeading, GUTTER, BG, CARD, INK, TEXT, SUB, BLUE, TINT, DANGER, LINE, Glyph, IconButton } from './Kit'

const SCALE:number=0.89
const HOURS:number[]=Array.from({length:24},(_:number,i:number)=>i)

@ComponentV2
export struct Timetable {
  @Require @Param vm:Model
  @Computed
  get untimed():Item[] {return pendingItems(this.vm.schedule,this.vm.data.options.hiddenPending)}
  @Computed
  get dayPending():Item[] {return this.vm.single?pendingOnDay(this.vm.schedule,this.dates[0]).filter(i=>
    !this.vm.data.options.hiddenPending?.includes(i.id)):[]}
  @Computed
  get points():PointGroup[] {return pointGroups(this.vm.schedule,this.dates,this.history)}
  @Local choices:StartPoint[]=[]
  @Local widthVp:number=320
  @Local history:boolean=false
  @Local overlap:string[]=[]
  @Local showGroup:boolean=false
  @Local dragging:string=''
  @Local dx:number=0
  @Local dy:number=0
  @Local resize:number=0
  @Local hint:string=''
  @Local pageX:number=0
  private endedDrag:number=0
  private grabRevision:number=0
  private paging:boolean=false
  private panAccepted:boolean=false
  private moved:boolean=false
  private pressX:number=0
  private pressY:number=0
  private motion(e:TouchEvent):void {
    const p=e.touches[0] ?? e.changedTouches[0]
    if (!p) return
    if (e.type===TouchType.Down) {
      this.moved=false
      this.pressX=p.windowX
      this.pressY=p.windowY
    } else if (Math.abs(p.windowX-this.pressX)>9 || Math.abs(p.windowY-this.pressY)>9) {
      this.moved=true
    }
  }
  private followPage(e:GestureEvent):void {
    if (!this.panAccepted || this.dragging || this.paging || !this.vm.motion(1))return
    this.pageX=Math.max(-this.widthVp,Math.min(this.widthVp,e.offsetX))*0.85
  }
  private finishPage(e:GestureEvent):void {
    if (this.dragging || Date.now()-this.endedDrag<250 || !this.panAccepted) {
      this.snapPage()
      return
    }
    this.panAccepted=false
    if (Math.abs(e.offsetX)>Math.min(72,this.widthVp*0.18) || (Math.abs(e.velocityX)>800 && Math.abs(e.offsetX)>28)) {
      this.change((e.offsetX<0?1:-1)*(this.vm.single?1:7))
    } else this.snapPage()
  }
  private snapPage():void {
    this.panAccepted=false
    if (!this.pageX || this.paging)return
    this.getUIContext().animateTo({duration:this.vm.motion(185),curve:Curve.EaseOut},()=>{this.pageX=0})
  }
  private startDrag(c:Cell,event:GestureEvent):void {
    if (this.paging || this.compact(c) || c.block.status==='COMPLETED' || !event.fingerList.length) return
    const h=(c.end-c.start)*SCALE
    const y=event.fingerList[0].localY
    this.panAccepted=false
    this.pageX=0
    this.grabRevision=this.vm.schedule.revision
    this.resize=h>36 && y<9?-1:h>36 && y>h-9?1:0
    this.dx=0
    this.dy=0
    this.dragging=c.id
    this.hint=hm(c.start)+' – '+hm(c.end)
  }
  private shiftDay(c:Cell):number {
    if (this.vm.single || this.resize) return 0
    return Math.max(-c.dayNumber,Math.min(6-c.dayNumber,Math.round(this.dx/this.col)))
  }
  private amount(c:Cell):number {
    const move=Math.round(this.dy/SCALE/5)*5
    if(this.resize<0) return Math.max(-c.start,Math.min(c.end-c.start-5,move))
    if(this.resize>0) return Math.max(c.start+5-c.end,Math.min(1440-c.end,move))
    return Math.max(-c.start,Math.min(1440-c.end,move))
  }
  private follow(c:Cell,event:GestureEvent):void {
    if (this.dragging!==c.id) return
    this.dx=this.resize||this.vm.single?0:event.offsetX
    this.dy=event.offsetY
    const delta=this.amount(c)
    this.hint='周'+DAYS[weekday(inDay(c.day,this.shiftDay(c)))-1]+'  '+
      hm(c.start+(this.resize>0?0:delta))+' – '+hm(c.end+(this.resize<0?0:delta))
  }
  resetDrag():void {
    if(!this.dragging)return
    this.endedDrag=Date.now()
    this.getUIContext().animateTo({duration:this.vm.motion(220),curve:Curve.EaseOut},()=>{
      this.dragging='';this.dx=0;this.dy=0;this.resize=0;this.hint=''
    })
  }
  async commitDrag(c:Cell):Promise<void> {
    if (this.dragging!==c.id) return
    try {
      const days=this.shiftDay(c)
      const delta=this.amount(c)
      if (!days && !delta) return
      const b=c.block
      const jump=at(inDay(c.day,days),0,this.vm.zone)-at(c.day,0,this.vm.zone)
      const left=ms(b.startAt)+jump+(this.resize>0?0:delta*MINUTE)
      const right=ms(b.endAt)+jump+(this.resize<0?0:delta*MINUTE)
      const a=action(this.vm.data,'MOVE','已调整时间',b.id)
      a.base=this.grabRevision
      if (await this.vm.commit(a,(s:State,cmd:Action)=>moveSlot(s,cmd,b.id,ms(b.startAt),left,right,uuid()))) {
        this.vm.focusId=b.id
      }
    } catch (e) {this.vm.failure(e as Error)}
    finally {this.resetDrag()}
  }
  private scroll:Scroller=new Scroller()
  @Computed
  get dates():string[]{return weekDates(this.vm.focusDay||this.vm.today,this.vm.data.options.weekStart,this.vm.single)}
  @Computed
  get cells():Cell[]{
    const cells:Cell[]=[]
    const colors=calendarColors(this.vm.schedule)
    this.dates.forEach((d:string,i:number)=>cells.push(...layout(this.vm.schedule,d,i,this.history,colors)))
    return cells
  }
  @Computed
  get availableWidth():number {return Math.max(this.widthVp-43,180)}
  @Computed
  get col():number {return this.availableWidth/this.dates.length}
  @Computed
  get cursor():number {return minuteOf(this.vm.now,this.vm.zone)}
  @Computed
  get periods():Period[] {
    return this.vm.schedule.semesters.find(t=>t.id===this.vm.data.options.termId)?.periods ?? []
  }

  @Computed
  get heading():string {
    const range=this.vm.single?md(this.dates[0])+'  星期'+DAYS[weekday(this.dates[0])-1]:
      md(this.dates[0])+' – '+md(this.dates[6])
    return [teachingWeek(this.vm.schedule,this.vm.focusDay||this.vm.today),range].filter((v:string)=>!!v).join('  ·  ')
  }

  @Monitor('vm.focusTick')
  onLocation():void {
    const cell=this.cells.find(c=>c.block.id===this.vm.focusId)
    if (cell) this.center(cell.start)
  }

  center(minute:number):void {
    this.scroll.scrollTo({xOffset:0,yOffset:Math.max(0,(minute-90)*SCALE),animation:{duration:this.vm.motion(250),curve:Curve.EaseOut}})
  }
  change(days:number):void {
    if(this.paging || this.dragging) return
    const direction:number=days>0?1:-1
    const target=inDay(this.vm.focusDay||this.vm.today,days)
    if(!this.vm.motion(1)){
      this.vm.focusDay=target
      this.vm.focusId=''
      this.pageX=0
      return
    }
    this.paging=true
    const tick=this.vm.focusTick
    this.getUIContext().animateTo({duration:100,curve:Curve.EaseIn,onFinish:()=>{
      if(tick===this.vm.focusTick) {
        this.vm.focusDay=target
        this.vm.focusId=''
      }
      this.pageX=direction*this.widthVp*0.45
      this.getUIContext().animateTo({duration:160,curve:Curve.EaseOut,onFinish:()=>{this.paging=false}},()=>{
        this.pageX=0
      })
    }},()=>{this.pageX=-direction*Math.max(Math.abs(this.pageX),this.widthVp*0.45)})
  }

  color(c:Cell):Resource {
    if(c.block.status==='BLOCKED')return $r('app.color.rose')
    return [TINT,$r('app.color.lilac'),$r('app.color.green'),$r('app.color.sand'),$r('app.color.aqua'),$r('app.color.blush')][c.color]
  }
  cellDuration(c:Cell):number {
    if(!this.compact(c)) return c.end-c.start
    return this.cells.filter(v=>v.day===c.day && c.group.includes(v.block.id)).reduce((n,v)=>Math.max(n,v.end),c.end)-c.start
  }
  compact(c:Cell):boolean {return c.width>1 && this.col/c.width<40}
  originX(c:Cell):number {return 43+this.col*c.dayNumber+(this.compact(c)?0:c.column*this.col/c.width)}
  cardWidth(c:Cell):number {return Math.max(12,(this.compact(c)?this.col:this.col/c.width)-2)}
  blank(x:number,y:number):void {
    if (x<43 || this.moved || this.panAccepted || this.dragging || this.paging || Date.now()-this.endedDrag<250) return
    const day=this.dates[Math.min(this.dates.length-1,Math.floor((x-43)/this.col))]
    const minute=Math.min(1425,Math.max(0,Math.round(y/SCALE/15)*15))
    this.vm.quickStart=at(day,minute,this.vm.zone)
    this.vm.quickEnd=this.vm.quickStart+60*MINUTE
    this.vm.quickSlot=''
    this.vm.showQuick=true
  }
  open(c:Cell):void {
    if (this.moved || this.panAccepted || this.paging || this.dragging || Date.now()-this.endedDrag<250) return
    if(c.block.status==='COMPLETED'){
      this.vm.go('detail',c.block.itemId,c.block.id)
      return
    }
    if (c.group.length>1 && this.compact(c)) {
      this.choices=[]
      this.overlap=c.group
      this.showGroup=true
      return
    }
    this.vm.quickSlot=c.block.id
    this.vm.quickStart=ms(c.block.startAt)
    this.vm.quickEnd=ms(c.block.endAt)
    this.vm.showQuick=true
  }

  @Builder
  groupSheet() {
    Column({space:12}) {
      Text('同一时段的安排').fontSize(20).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%')
      Scroll() {
        Column({space:8}) {
          ForEach(this.choices,(p:StartPoint)=>{
            Row() {
              Column({space:6}) {
                Text(p.title).fontSize(17).fontWeight(FontWeight.Medium).fontColor(TEXT)
                Text(hm(p.minute)+' 开始 · 结束待定').fontSize(14).fontColor(SUB)
              }.alignItems(HorizontalAlign.Start).layoutWeight(1)
              Glyph({icon:$r('app.media.ic_next'),tint:INK,px:16})
            }.padding(16).width('100%').backgroundColor(TINT).borderRadius(16).onClick(()=>{
              this.showGroup=false
              this.vm.go('detail',p.itemId)
            })
          },(p:StartPoint)=>p.itemId)
          ForEach(this.cells.filter((c:Cell)=>this.overlap.includes(c.block.id)),(c:Cell)=>{
            Row({space:12}) {
              Glyph({icon:$r('app.media.ic_calendar'),tint:INK})
              Column({space:4}) {
                Text(title(this.vm.schedule,c.block)).fontSize(17).fontColor(TEXT)
                Text(timeLabel(c.block,this.vm.zone)+'  '+locationOf(this.vm.schedule,c.block)).fontSize(13).fontColor(SUB)
              }.layoutWeight(1).alignItems(HorizontalAlign.Start)
              Glyph({icon:$r('app.media.ic_next'),tint:SUB,px:16})
            }.width('100%').padding(16).backgroundColor(this.color(c)).borderRadius(16)
            .onClick(()=>{
              this.showGroup=false
              this.vm.go('detail',c.block.itemId,c.block.id)
            })
          },(c:Cell)=>c.id)
        }.width('100%')
      }.layoutWeight(1).width('100%').align(Alignment.Top).scrollBar(BarState.Off)
    }.height('100%').padding(20)
  }

  @Builder
  header() {
    RootHeading({text:'课表',subtitle:this.heading,showDate:true,inset:GUTTER-10,
      trailing:this.vm.lastTab>=0?'返回详情':'',
      reset:()=>{
        this.vm.tab=this.vm.lastTab
        this.vm.lastTab=-1
        this.vm.go('detail',this.vm.returnRoute.id,this.vm.returnRoute.slot)
      },pick:()=>this.getUIContext().showDatePickerDialog({
        selected:new Date(at(this.vm.focusDay||this.vm.today,720,this.vm.zone)),onAccept:(v:DatePickerResult)=>{
          this.vm.focusDay=String(v.year)+'-'+String((v.month as number)+1).padStart(2,'0')+'-'+String(v.day).padStart(2,'0')
        }})}) {
      Button(this.vm.single?'周视图':'日视图').fontSize(14).height(34).fontColor(INK).backgroundColor(TINT)
        .responseRegion({x:0,y:-7,width:'100%',height:48})
        .onClick(()=>{this.vm.single=!this.vm.single})
      IconButton({icon:$r('app.media.ic_calendar'),label:'回到今天',press:()=>{
        this.vm.focusDay=this.vm.today;this.vm.focusId='';this.center(this.cursor)
      }})
      IconButton({icon:$r('app.media.ic_filter'),label:this.history?'隐藏历史记录':'显示历史记录',
        tint:this.history?BLUE:TEXT,press:()=>{this.history=!this.history}})
    }
    if(!this.vm.single) {
      Row() {
        Blank().width(43)
        ForEach(this.dates,(d:string)=>{
          Column({space:3}) {
            Text(DAYS[weekday(d)-1]).fontSize(12).fontColor(SUB)
            Text(String(Number(d.slice(-2)))).fontSize(14).fontWeight(FontWeight.Medium)
              .fontColor(d===this.vm.today?Color.White:d===this.vm.focusDay?INK:TEXT).width(29).height(24)
              .backgroundColor(d===this.vm.today?FILL:d===this.vm.focusDay?TINT:Color.Transparent)
              .borderRadius(12).textAlign(TextAlign.Center)
          }.width(this.col).height(52).translate({x:this.pageX}).onClick(()=>{this.vm.focusDay=d;this.vm.single=true})
        },(d:string)=>d)
      }.width('100%').clip(true)
    }
  }

  @Builder
  cell(c:Cell) {
    Column({space:2}) {
      if (this.compact(c)) {
        Text(c.group.length+' 项').fontSize(11).fontColor(INK).fontWeight(FontWeight.Bold)
          .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
      } else if (this.vm.single && c.end-c.start<56) {
        Row({space:6}) {
          Text(title(this.vm.schedule,c.block)).fontWeight(FontWeight.Medium).fontColor(TEXT).fontSize(13)
            .maxLines(1).layoutWeight(1).textOverflow({overflow:TextOverflow.Ellipsis})
          if (this.cardWidth(c)>170) {
            Text(timeLabel(c.block,this.vm.zone)).fontColor(SUB).fontSize(11).maxLines(1)
          }
        }.width('100%').constraintSize({minHeight:15})
      } else {
        Text(title(this.vm.schedule,c.block)).fontWeight(FontWeight.Bold).fontColor(TEXT)
          .fontSize(this.vm.single?15:11).maxLines(this.vm.single || c.end-c.start<44?1:2)
          .textOverflow({overflow:TextOverflow.Ellipsis})
        if (this.vm.single || c.end-c.start>=64) {
          Text(this.vm.single?timeLabel(c.block,this.vm.zone):hm(c.start)).fontSize(this.vm.single?13:10)
            .fontColor(SUB).maxLines(1)
        }
        if (locationOf(this.vm.schedule,c.block) && c.end-c.start>=85) {
          Text(locationOf(this.vm.schedule,c.block)).fontSize(this.vm.single?13:10).fontColor(SUB)
            .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        }
      }
      if (c.block.status==='BLOCKED' && c.end-c.start>78) {
        Text('需处理').fontSize(11).fontColor(DANGER)
      }
    }.alignItems(HorizontalAlign.Start).justifyContent(c.end-c.start<56?FlexAlign.Center:FlexAlign.Start)
    .padding({left:this.vm.single?8:3,right:this.vm.single?8:2,top:c.end-c.start<56?0:this.vm.single?6:3})
    .backgroundColor(this.color(c)).width(this.cardWidth(c))
    .height(Math.max(17,this.cellDuration(c)*SCALE-2+(this.dragging===c.id?this.resize*this.dy:0))).borderRadius(this.vm.single?12:6).clip(true)
    .border({width:c.block.id===this.vm.focusId?1.8:c.block.mobility==='LOCKED'?1:0,color:c.block.status==='BLOCKED'?DANGER:BLUE})
    .position({x:this.originX(c)+1,y:c.start*SCALE+1})
    .translate({x:this.dragging===c.id?this.dx:this.pageX,y:this.dragging===c.id && this.resize<=0?this.dy:0})
    .zIndex(this.dragging===c.id?6:1).opacity(this.dragging===c.id?0.88:Math.max(0.08,1-Math.abs(this.pageX)*2/this.widthVp))
    .shadow({radius:this.dragging===c.id?12:0,offsetY:4,color:this.dragging===c.id?'#351344A2':Color.Transparent})
    .accessibilityGroup(true).accessibilityText(title(this.vm.schedule,c.block)+' '+timeLabel(c.block,this.vm.zone))
    .onClick(()=>this.open(c))
    .gesture(GestureGroup(GestureMode.Sequence,
      LongPressGesture({duration:370}).onAction((e:GestureEvent)=>this.startDrag(c,e)),
      PanGesture({direction:PanDirection.All,distance:3})
        .onActionUpdate((e:GestureEvent)=>this.follow(c,e)).onActionEnd(()=>this.commitDrag(c))
    ).onCancel(()=>this.resetDrag()))
  }

  @Builder
  point(group:PointGroup) {
    Row({space:3}) {
      if(this.vm.single) { Circle({width:6,height:6}).fill(CARD).stroke(INK).strokeWidth(1.6) }
      Text(group.points.length>1?group.points.length+' 项':group.points[0].title)
        .fontColor(INK).fontWeight(FontWeight.Medium).fontSize(this.vm.single?13:11)
        .minFontSize(this.vm.single?12:9).maxFontSize(this.vm.single?13:11)
        .maxLines(this.vm.single?1:2).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
      if(this.vm.single) {
        Text(hm(group.minute)+' 开始 · 结束待定').fontSize(11).fontColor(SUB)
      }
    }.width(this.col-3).height(24).padding({left:this.vm.single?7:2,right:this.vm.single?7:2}).backgroundColor(CARD)
      .border({width:1,color:INK}).borderRadius(8)
      .position({x:44+group.dayIndex*this.col,y:Math.max(0,Math.min(1440*SCALE-24,group.minute*SCALE-12))})
      .translate({x:this.pageX}).zIndex(4).responseRegion({x:0,y:-6,width:'100%',height:36})
      .accessibilityGroup(true).accessibilityText(hm(group.minute)+' 开始，'+group.points.map((p:StartPoint)=>p.title).join('、'))
      .onClick(()=>{
        if(this.moved || this.paging || this.dragging || this.panAccepted)return
        if(group.points.length===1)this.vm.go('detail',group.points[0].itemId)
        else {
          this.overlap=[]
          this.choices=group.points
          this.showGroup=true
        }
      })
  }

  build() {
    Column() {
      this.header()
      if (this.untimed.length) {
        Row({space:7}) {
          Glyph({icon:$r('app.media.ic_clock'),px:16,tint:INK})
          Text('信息待定 · '+this.untimed.length).fontSize(14).fontWeight(FontWeight.Medium).fontColor(INK)
          Text(this.dayPending.length?'当天 · '+this.dayPending.map((i:Item)=>i.title).join('、'):
            incompleteSummary(this.untimed)).fontColor(SUB).fontSize(13).maxLines(1)
            .textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
          Glyph({icon:$r('app.media.ic_next'),px:14,tint:SUB})
        }.height(44).width('100%').padding({left:12,right:10}).margin({bottom:6})
          .borderRadius(14).backgroundColor(TINT).onClick(()=>this.vm.go('untimed'))
      }
      Scroll(this.scroll) {
        Stack({alignContent:Alignment.TopStart}) {
          Column().width('100%').height(SCALE*1440)
            .onClick((e:ClickEvent)=>this.blank(e.x,e.y))
            .gesture(LongPressGesture({duration:450}).onAction((e:GestureEvent)=>{
              if (e.fingerList.length) this.blank(e.fingerList[0].localX,e.fingerList[0].localY)
            }))
          ForEach(HOURS,(h:number)=>{
            Row({space:4}) {
              Text(hm(h*60)).fontSize(11).fontColor(SUB).width(39)
                .opacity(this.dates.includes(this.vm.today) && Math.abs(this.cursor-h*60)<18?0:1)
              Divider().strokeWidth(0.55).color(LINE).layoutWeight(1)
            }.width('100%').height(16).position({x:0,y:Math.max(0,h*60*SCALE-8)}).hitTestBehavior(HitTestMode.None)
          },(h:number)=>String(h))
          ForEach(this.periods,(v:Period)=>{
            Text('第'+v.periodNo+'节').fontSize(9).fontColor(INK).textAlign(TextAlign.Center)
              .width(38).height(14).backgroundColor(TINT).borderRadius(5)
              .position({x:0,y:(v.startMinute+v.endMinute)/2*SCALE-7}).hitTestBehavior(HitTestMode.None)
          },(v:Period)=>v.periodNo+'-'+v.startMinute+'-'+v.endMinute)
          ForEach(this.dates,(d:string,i:number)=>{
            Column().width(0.55).height('100%').backgroundColor(LINE).position({x:43+i*this.col,y:0})
            .hitTestBehavior(HitTestMode.None)
          },(d:string)=>d)
          ForEach(this.cells,(c:Cell)=>{
            if (!this.compact(c) || c.group[0]===c.block.id) { this.cell(c) }
          },(c:Cell)=>c.id+'-'+c.color+'-'+c.block.revision+'-'+c.start+'-'+c.end+'-'+c.group.join('.')+'-'+c.width+'-'+c.column+'-'+c.dayNumber+'-'+this.vm.item(c.block.itemId)?.revision)
          ForEach(this.points,(g:PointGroup)=>{this.point(g)},
            (g:PointGroup)=>g.key+'-'+g.dayIndex+'-'+this.vm.single+'-'+JSON.stringify(g.points))
          if (this.dates.includes(this.vm.today)) {
            Row() {
              Text(hm(this.cursor)).width(42).height(18).textAlign(TextAlign.Center).fontSize(11).fontColor(Color.White)
                .backgroundColor(FILL).borderRadius(8)
              Circle({width:6,height:6}).fill(BLUE)
              Divider().strokeWidth(1.1).color(BLUE).layoutWeight(1)
            }.width('100%').position({x:0,y:this.cursor*SCALE-9}).hitTestBehavior(HitTestMode.None)
          }
        }.width('100%').height(1440*SCALE).clip(true)
      }.layoutWeight(1).width('100%').scrollBar(BarState.Off)
      .onAppear(()=>{this.scroll.scrollTo({xOffset:0,yOffset:7*60*SCALE-10})})
      .onTouch((e:TouchEvent)=>this.motion(e))
      .parallelGesture(PanGesture({direction:PanDirection.Horizontal,distance:13})
        .onActionStart(()=>{this.moved=true;this.panAccepted=!this.dragging && !this.paging && Date.now()-this.endedDrag>=250})
        .onActionUpdate((e:GestureEvent)=>this.followPage(e)).onActionEnd((e:GestureEvent)=>this.finishPage(e))
        .onActionCancel(()=>this.snapPage()))
      Row() {
        IconButton({icon:$r('app.media.ic_prev'),label:'上一页',px:18,press:()=>this.change(this.vm.single?-1:-7)})
        Blank()
        Row({space:7}) {
        Glyph({icon:$r('app.media.ic_plus'),px:16,tint:INK})
        Text(this.hint || '点选空白时间添加安排').fontSize(13).fontColor(SUB)
      }.height(46).onClick(()=>{
        if (this.dragging || this.paging)return
        this.vm.quickStart=this.vm.focusDay && this.vm.focusDay!==this.vm.today?
          at(this.vm.focusDay,540,this.vm.zone):Math.ceil((this.vm.now+MINUTE)/(15*MINUTE))*15*MINUTE
        this.vm.quickEnd=this.vm.quickStart+60*MINUTE;this.vm.quickSlot='';this.vm.showQuick=true
        })
        Blank()
        IconButton({icon:$r('app.media.ic_next'),label:'下一页',px:18,press:()=>this.change(this.vm.single?1:7)})
      }.width('100%')
    }.width('100%').height('100%').backgroundColor(BG).padding({left:10,right:10})
    .onAreaChange((old:Area,area:Area)=>{this.widthVp=Number(area.width)-20})
    .bindSheet($$this.showGroup,this.groupSheet(),{height:'50%',detents:['50%','86%'],dragBar:true,backgroundColor:CARD})
  }
}
