import { State, Action } from '../domain/State'
import { moveSlot } from '../domain/CalendarActions'
import { Model, action, uuid } from '../app/Model'
import { pendingItems, pendingOnDay, PointGroup, pointGroups, StartPoint, incompleteSummary } from '../domain/Pending'
import { Item, Period } from '../domain/Contracts'
import { ms, at, hm, minuteOf, inDay, weekday, MINUTE } from '../domain/Time'
import { axisMarks, AxisMark, dragOffset, nearestSlot, SlotTarget, DAYS, md, Cell, weekDates, teachingWeek, layout, calendarColors, timeLabel, title, locationOf } from '../domain/Views'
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
    const edge=Math.min(20,h*0.3)
    this.resize=h>32 && y<edge?-1:h>32 && y>h-edge?1:0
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
    this.dy=dragOffset(c.start,c.end,this.resize,event.offsetY,SCALE)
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
  get cellMap():Map<string,Cell> {
    return new Map(this.cells.map(c=>[c.id,c]))
  }
  @Computed
  get visibleCells():Cell[] {
    return this.cells.filter(c=>!this.compact(c) || c.group[0]===c.block.id)
  }

  // Keep the native node across moves. A retained builder argument is only a
  // fallback for its exit frame, never the source of current geometry or taps.
  currentCell(seed:Cell):Cell {return this.cellMap.get(seed.id) ?? seed}
  follows(seed:Cell):boolean {
    return this.dragging===seed.id && this.grabRevision===this.vm.schedule.revision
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
  get marks():AxisMark[] {
    return axisMarks(this.periods,this.dates.includes(this.vm.today)?this.cursor:-1,SCALE)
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
    else {
      const group=this.points.find(g=>g.points.some(p=>'point:'+p.itemId===this.vm.focusId))
      if(group)this.center(group.minute)
    }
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

  blocked(c:Cell):boolean {return this.compact(c)?c.groupBlocked:c.block.status==='BLOCKED'}
  locked(c:Cell):boolean {return this.compact(c)?c.groupLocked:c.block.mobility==='LOCKED'}
  focused(c:Cell):boolean {return this.compact(c)?c.group.includes(this.vm.focusId):c.block.id===this.vm.focusId}
  color(c:Cell):Resource {
    if(this.blocked(c))return $r('app.color.rose')
    return [TINT,$r('app.color.lilac'),$r('app.color.green'),$r('app.color.sand'),$r('app.color.aqua'),$r('app.color.blush')][c.color]
  }
  cellDuration(c:Cell):number {
    if(!this.compact(c)) return c.end-c.start
    return this.cells.filter(v=>v.day===c.day && c.group.includes(v.block.id)).reduce((n,v)=>Math.max(n,v.end),c.end)-c.start
  }
  compact(c:Cell):boolean {return c.width>1 && this.col/c.width<40}
  originX(c:Cell):number {return 43+this.col*c.dayNumber+(this.compact(c)?0:c.column*this.col/c.width)}
  cardWidth(c:Cell):number {return Math.max(12,(this.compact(c)?this.col:this.col/c.width)-2)}
  blank(x:number,y:number,hold:boolean=false):void {
    if (x<43 || this.moved || this.panAccepted || this.dragging || this.paging || Date.now()-this.endedDrag<250) return
    if(!hold) {
      const picked=nearestSlot(this.visibleCells.map((c:Cell):SlotTarget=>{
        return {id:c.id,left:this.originX(c)+1,top:c.start*SCALE+1,width:this.cardWidth(c),
          height:Math.max(17,this.cellDuration(c)*SCALE-2)}
      }),x,y)
      const cell=this.cellMap.get(picked)
      if(cell) {this.open(cell);return}
    }
    const day=this.dates[Math.min(this.dates.length-1,Math.floor((x-43)/this.col))]
    const minute=Math.min(1425,Math.max(0,Math.round(y/SCALE/15)*15))
    this.vm.quickStart=at(day,minute,this.vm.zone)
    this.vm.quickEnd=this.vm.quickStart+60*MINUTE
    this.vm.quickSlot=''
    this.vm.showQuick=true
  }
  open(c:Cell):void {
    if (this.moved || this.panAccepted || this.paging || this.dragging || Date.now()-this.endedDrag<250) return
    if (c.group.length>1 && this.compact(c)) {
      this.choices=[]
      this.overlap=c.group
      this.showGroup=true
      return
    }
    if(c.block.status==='COMPLETED'){
      this.vm.go('detail',c.block.itemId,c.block.id)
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
                if(c.block.status==='BLOCKED') {Text('锁定冲突，需核对').fontSize(13).fontColor(DANGER)}
                else if(c.block.mobility==='LOCKED') {Text('已锁定').fontSize(13).fontColor(INK)}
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
      Button(this.vm.single?'周视图':'日视图').fontSize(14).maxFontScale(1.4).height(34).fontColor(INK).backgroundColor(TINT)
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
            Text(DAYS[weekday(d)-1]).fontSize(12).maxFontScale(1.35).fontColor(SUB)
            Text(String(Number(d.slice(-2)))).fontSize(14).maxFontScale(1.3).fontWeight(FontWeight.Medium)
              .fontColor(d===this.vm.today?Color.White:d===this.vm.focusDay?INK:TEXT).width(31).height(26)
              .backgroundColor(d===this.vm.today?FILL:d===this.vm.focusDay?TINT:Color.Transparent)
              .borderRadius(12).textAlign(TextAlign.Center)
          }.width(this.col).constraintSize({minHeight:52}).justifyContent(FlexAlign.Center)
            .accessibilityGroup(true).accessibilityText(d+'，星期'+DAYS[weekday(d)-1]+'，切换到日视图').translate({x:this.pageX}).onClick(()=>{this.vm.focusDay=d;this.vm.single=true})
        },(d:string)=>d)
      }.width('100%').clip(true)
    }
  }

  @Builder
  cell(seed:Cell) {
    Stack({alignContent:Alignment.TopEnd}) {
      Column({space:2}) {
      if (this.compact(this.currentCell(seed))) {
        Text(this.currentCell(seed).group.length+' 项').fontSize(11).maxFontScale(1.15).fontColor(INK).fontWeight(FontWeight.Bold)
          .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
      } else if (this.vm.single && this.currentCell(seed).end-this.currentCell(seed).start<56) {
        Row({space:6}) {
          Text(title(this.vm.schedule,this.currentCell(seed).block)).fontWeight(FontWeight.Medium).fontColor(TEXT).fontSize(13).maxFontScale(1.35)
            .maxLines(1).layoutWeight(1).textOverflow({overflow:TextOverflow.Ellipsis})
          if (this.cardWidth(this.currentCell(seed))>170) {
            Text(timeLabel(this.currentCell(seed).block,this.vm.zone)).fontColor(SUB).fontSize(11).maxFontScale(1.3).maxLines(1)
          }
        }.width('100%').constraintSize({minHeight:15})
      } else {
        Text(title(this.vm.schedule,this.currentCell(seed).block)).fontWeight(FontWeight.Bold).fontColor(TEXT)
          .fontSize(this.vm.single?15:11).maxFontScale(this.vm.single?1.35:1.15).maxLines(this.vm.single || this.currentCell(seed).end-this.currentCell(seed).start<44?1:2)
          .textOverflow({overflow:TextOverflow.Ellipsis})
        if (this.vm.single || this.currentCell(seed).end-this.currentCell(seed).start>=64) {
          Text(this.vm.single?timeLabel(this.currentCell(seed).block,this.vm.zone):hm(this.currentCell(seed).start)).fontSize(this.vm.single?13:10).maxFontScale(this.vm.single?1.3:1.08)
            .fontColor(SUB).maxLines(1)
        }
        if (locationOf(this.vm.schedule,this.currentCell(seed).block) && this.currentCell(seed).end-this.currentCell(seed).start>=85) {
          Text(locationOf(this.vm.schedule,this.currentCell(seed).block)).fontSize(this.vm.single?13:10).maxFontScale(this.vm.single?1.3:1.08).fontColor(SUB)
            .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        }
      }
      }.width('100%').height('100%')
        .alignItems(HorizontalAlign.Start).justifyContent(this.currentCell(seed).end-this.currentCell(seed).start<56?FlexAlign.Center:FlexAlign.Start)
        .padding({left:this.vm.single?8:3,right:this.locked(this.currentCell(seed))?14:this.vm.single?8:2,top:this.currentCell(seed).end-this.currentCell(seed).start<56?0:6})
      if (this.blocked(this.currentCell(seed))) {
        Text('!').width(13).height(14).textAlign(TextAlign.Center).fontSize(11).maxFontScale(1.08).fontColor(Color.White)
          .fontWeight(FontWeight.Bold).backgroundColor(DANGER).borderRadius(6).margin({top:1,right:1})
          .hitTestBehavior(HitTestMode.None)
      } else if(this.locked(this.currentCell(seed))) {
        Glyph({icon:$r('app.media.ic_lock'),px:12,tint:INK}).margin({top:2,right:2})
          .hitTestBehavior(HitTestMode.None)
      }
      if(!this.compact(this.currentCell(seed)) && this.cellDuration(this.currentCell(seed))*SCALE>32 && this.currentCell(seed).block.status!=='COMPLETED') {
        Column() {
          Row().height(2).width(13).borderRadius(2).backgroundColor(INK)
          Blank()
          Row().height(2).width(13).borderRadius(2).backgroundColor(INK)
        }.width('100%').height('100%').padding({top:2,bottom:2}).opacity(this.follows(seed)?0.95:0.35)
          .hitTestBehavior(HitTestMode.None)
      }
    }
    .backgroundColor(this.color(this.currentCell(seed))).width(this.cardWidth(this.currentCell(seed)))
    .height(Math.max(17,this.cellDuration(this.currentCell(seed))*SCALE-2+(this.follows(seed)?this.resize*this.dy:0))).borderRadius(this.vm.single?12:6).clip(true)
    .border({width:this.focused(this.currentCell(seed))?2:this.locked(this.currentCell(seed))?1:0,color:this.blocked(this.currentCell(seed))?DANGER:BLUE})
    .position({x:this.originX(this.currentCell(seed))+1,y:this.currentCell(seed).start*SCALE+1})
    .animation({duration:this.dragging?0:this.vm.motion(230),curve:Curve.EaseOut})
    .translate({x:this.follows(seed)?this.dx:this.pageX,y:this.follows(seed) && this.resize<=0?this.dy:0})
    .zIndex(this.follows(seed)?6:1).opacity(this.follows(seed)?0.88:Math.max(0.08,1-Math.abs(this.pageX)*2/this.widthVp))
    .shadow({radius:this.follows(seed)?12:0,offsetY:4,color:this.follows(seed)?'#351344A2':Color.Transparent})
    .accessibilityGroup(true).accessibilityText((this.compact(this.currentCell(seed))?this.currentCell(seed).group.length+' 项安排':title(this.vm.schedule,this.currentCell(seed).block))+' '+timeLabel(this.currentCell(seed).block,this.vm.zone)+
      (this.blocked(this.currentCell(seed))?'，锁定冲突':this.locked(this.currentCell(seed))?'，已锁定':''))
    .onClick(()=>this.open(this.currentCell(seed)))
    .gesture(GestureGroup(GestureMode.Sequence,
      LongPressGesture({duration:370}).onAction((e:GestureEvent)=>this.startDrag(this.currentCell(seed),e)),
      PanGesture({direction:PanDirection.All,distance:3})
        .onActionUpdate((e:GestureEvent)=>this.follow(this.currentCell(seed),e)).onActionEnd(()=>this.commitDrag(this.currentCell(seed)))
    ).onCancel(()=>this.resetDrag()))
  }

  @Builder
  point(group:PointGroup) {
    Row({space:3}) {
      if(this.vm.single) { Circle({width:6,height:6}).fill(CARD).stroke(INK).strokeWidth(1.6) }
      Text(group.points.length>1?group.points.length+' 项':group.points[0].title)
        .fontColor(INK).fontWeight(FontWeight.Medium).fontSize(this.vm.single?13:11)
        .minFontSize(this.vm.single?11:9).maxFontSize(this.vm.single?13:11).maxFontScale(this.vm.single?1.3:1.12)
        .maxLines(this.vm.single?1:2).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
      if(this.vm.single) {
        Text(hm(group.minute)+' 开始 · 结束待定').fontSize(11).maxFontScale(1.3).fontColor(SUB)
      }
    }.width(this.col-3).height(28).clip(true).padding({left:this.vm.single?7:2,right:this.vm.single?7:2}).backgroundColor(CARD)
      .border({width:group.points.some(p=>'point:'+p.itemId===this.vm.focusId)?2:1,color:INK}).borderRadius(8)
      .position({x:44+group.dayIndex*this.col,y:Math.max(0,Math.min(1440*SCALE-28,group.minute*SCALE-14))})
      .translate({x:this.pageX}).zIndex(4).responseRegion({x:0,y:-10,width:'100%',height:48})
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
          Text('信息待定 · '+this.untimed.length).fontSize(14).maxFontScale(1.45).fontWeight(FontWeight.Medium).fontColor(INK)
          Text(this.dayPending.length?'当天 · '+this.dayPending.map((i:Item)=>i.title).join('、'):
            incompleteSummary(this.untimed)).fontColor(SUB).fontSize(13).maxLines(1)
            .textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
          Glyph({icon:$r('app.media.ic_next'),px:14,tint:SUB})
        }.constraintSize({minHeight:48}).width('100%').padding({left:12,right:10}).margin({bottom:6})
          .borderRadius(14).backgroundColor(TINT).onClick(()=>this.vm.go('untimed'))
      }
      Scroll(this.scroll) {
        Stack({alignContent:Alignment.TopStart}) {
          Column().width('100%').height(SCALE*1440)
            .onClick((e:ClickEvent)=>this.blank(e.x,e.y))
            .gesture(LongPressGesture({duration:450}).onAction((e:GestureEvent)=>{
              if (e.fingerList.length) this.blank(e.fingerList[0].localX,e.fingerList[0].localY,true)
            }))
          ForEach(HOURS,(h:number)=>{
            Divider().strokeWidth(0.55).color(LINE).width('100%').position({x:43,y:h*60*SCALE})
              .hitTestBehavior(HitTestMode.None)
          },(h:number)=>String(h))
          ForEach(this.marks,(v:AxisMark)=>{
            Text(v.label).fontSize(v.period?9:11).fontColor(v.period?INK:SUB)
              .textAlign(v.period?TextAlign.Center:TextAlign.Start).maxLines(1).maxFontScale(1.1)
              .width(38).height(v.height).backgroundColor(v.period?TINT:Color.Transparent).borderRadius(5)
              .position({x:0,y:v.top}).hitTestBehavior(HitTestMode.None)
          },(v:AxisMark)=>v.id+'-'+v.top)
          ForEach(this.dates,(d:string,i:number)=>{
            Column().width(0.55).height('100%').backgroundColor(LINE).position({x:43+i*this.col,y:0})
            .hitTestBehavior(HitTestMode.None)
          },(d:string,i:number)=>String(i))
          ForEach(this.visibleCells,(seed:Cell)=>{this.cell(seed)},(c:Cell)=>c.id)
          ForEach(this.points,(g:PointGroup)=>{this.point(g)},
            (g:PointGroup)=>g.key+'-'+g.dayIndex+'-'+this.vm.single+'-'+JSON.stringify(g.points))
          if (this.dates.includes(this.vm.today)) {
            Row() {
              Text(hm(this.cursor)).width(42).height(18).textAlign(TextAlign.Center).fontSize(11).maxFontScale(1.08).fontColor(Color.White)
                .backgroundColor(FILL).borderRadius(8)
              Circle({width:6,height:6}).fill(BLUE)
              Divider().strokeWidth(1.1).color(BLUE).layoutWeight(1)
            }.width('100%').position({x:0,y:Math.min(1440*SCALE-18,Math.max(0,this.cursor*SCALE-9))}).hitTestBehavior(HitTestMode.None)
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
        Text(this.hint || '点选空白时间添加安排').fontSize(13).maxFontScale(1.45).fontColor(SUB)
      }.constraintSize({minHeight:48}).onClick(()=>{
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
