import { Model } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { State } from '../domain/State'
import { Item, PendingCourse } from '../domain/Contracts'
import { courseHint, guidanceFor, hidePending, pendingItems, timeHint, weekHint } from '../domain/Pending'
import {
  BG, CARD, TEXT, SUB, INK, BLUE, TINT, SOFT, LINE, DANGER, FILL,
  Glyph, MainButton, MenuLine, PageBar, Empty
} from './Kit'

@ComponentV2
export struct Untimed {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local ignored:boolean=false
  @Local selecting:boolean=false
  @Local picked:string[]=[]
  private guard=():boolean=>{
    if (!this.inSelection) return false
    this.exitSelection()
    return true
  }

  aboutToAppear():void {
    this.vm.guardUntimedBack=this.guard
  }
  aboutToDisappear():void {
    if (this.vm.guardUntimedBack===this.guard) this.vm.guardUntimedBack=undefined
  }

  @Computed
  get allPending():Item[] {
    return pendingItems(this.vm.schedule)
  }
  @Computed
  get activeCount():number {
    const ids=this.vm.data.options.hiddenPending ?? []
    return this.allPending.filter((i:Item)=>!ids.includes(i.id)).length
  }
  @Computed
  get hiddenCount():number {
    const ids=this.vm.data.options.hiddenPending ?? []
    return this.allPending.filter((i:Item)=>ids.includes(i.id)).length
  }
  @Computed
  get items():Item[] {
    const ids=this.vm.data.options.hiddenPending ?? []
    return this.allPending.filter((i:Item)=>ids.includes(i.id)===this.ignored)
  }
  @Computed
  get selected():string[] {
    const visible=new Set<string>(this.items.map((i:Item)=>i.id))
    return this.picked.filter((id:string)=>visible.has(id))
  }
  @Computed
  get allSelected():boolean {
    return this.items.length>0 && this.selected.length===this.items.length
  }
  @Computed
  get inSelection():boolean {
    return this.selecting && this.items.length>0
  }

  private animate(work:()=>void):void {
    const ms=this.vm.motion(180)
    if (ms && this.vm.ui) this.vm.ui.animateTo({duration:ms,curve:Curve.EaseOut},work)
    else work()
  }

  enterSelection(initialId:string=''):void {
    if (!this.items.length || this.flow.busy) return
    this.animate(()=>{
      this.selecting=true
      this.picked=initialId?[initialId]:[]
    })
  }
  exitSelection():void {
    this.animate(()=>{
      this.selecting=false
      this.picked=[]
    })
  }
  togglePick(id:string):void {
    this.picked=this.picked.includes(id)?this.picked.filter((v:string)=>v!==id):this.picked.concat([id])
  }
  toggleAll():void {
    this.picked=this.allSelected?[]:this.items.map((i:Item)=>i.id)
  }
  switchTab(next:boolean):void {
    if (next===this.ignored) return
    this.ignored=next
    this.selecting=false
    this.picked=[]
  }

  async hide(ids:string[],exitAfter:boolean=false):Promise<void> {
    const targets=Array.from(new Set<string>(ids))
    if (!targets.length) return
    const hide=!this.ignored
    try {
      await this.vm.local((state:State)=>hidePending(state,targets,hide))
      if (exitAfter) this.exitSelection()
      this.vm.notify(hide?
        (targets.length>1?'已忽略 '+targets.length+' 项补全提示，日程保留。可在「已忽略」恢复。':'已忽略补全，日程保留。可在「已忽略」恢复。'):
        (targets.length>1?'已恢复 '+targets.length+' 项补全提示':'已恢复补全提示'))
    } catch(err) {this.vm.failure(err as Error)}
  }

  async supplementSelected():Promise<void> {
    const ids=this.selected
    if (!ids.length) return
    if (await this.flow.supplement(ids)) this.exitSelection()
  }

  removeSelected():void {
    const ids=this.selected
    if (!ids.length) return
    this.vm.removeMany(ids,true,()=>this.exitSelection())
  }

  detailText(i:Item):string {
    return i.pendingTime?timeHint(i.pendingTime):'共 '+(i.pendingCourses?.length ?? 0)+' 个课次'
  }
  reason(i:Item):string {
    const g=guidanceFor(this.vm.schedule,i)
    return i.kind==='FLEXIBLE' || i.kind==='PROJECT'?'尚未参与自动规划':'待补充 · '+g.missing
  }

  @Builder
  tabChip(name:string,count:number,value:boolean) {
    Button({type:ButtonType.Capsule}) {
      Row({space:4}) {
        Text(name).fontSize(14).fontWeight(FontWeight.Medium).fontColor(this.ignored===value?Color.White:TEXT)
        Text(String(count)).fontSize(13).fontColor(this.ignored===value?Color.White:SUB)
      }
    }.height(38).padding({left:14,right:14}).backgroundColor(this.ignored===value?FILL:CARD)
      .responseRegion({x:0,y:-5,width:'100%',height:48})
      .accessibilityText(name+'，'+count+' 项'+(this.ignored===value?'，当前已选':''))
      .onClick(()=>this.switchTab(value))
  }

  @Builder
  batchAction(label:string,icon:Resource,tint:ResourceColor,bg:ResourceColor,press:()=>void,loading:boolean=false) {
    Button({type:ButtonType.Normal}) {
      Column({space:4}) {
        if (loading) {
          LoadingProgress().color(tint).width(20).height(20)
        } else {
          Glyph({icon:icon,px:20,tint:tint})
        }
        Text(label).fontSize(13).minFontSize(10).maxFontSize(13).maxFontScale(1.35)
          .fontWeight(FontWeight.Medium).fontColor(tint).maxLines(1)
      }.justifyContent(FlexAlign.Center).width('100%')
    }.layoutWeight(1).constraintSize({minHeight:54}).padding({left:6,right:6,top:8,bottom:8})
      .borderRadius(14).backgroundColor(bg)
      .opacity(this.selected.length && !this.flow.busy?1:0.45)
      .enabled(this.selected.length>0 && !this.flow.busy)
      .accessibilityText(label+(this.selected.length?'，已选 '+this.selected.length+' 项':'，请先选择日程'))
      .onClick(()=>press())
  }

  @Builder
  card(i:Item) {
    if (this.inSelection) {
      Column({space:8}) {
        Row({space:11}) {
          Stack() {
            if (this.selected.includes(i.id)) {
              Glyph({icon:$r('app.media.ic_check'),px:15,tint:Color.White})
                .transition(TransitionEffect.scale({x:0.5,y:0.5}).combine(TransitionEffect.OPACITY)
                  .animation({duration:this.vm.motion(150),curve:Curve.EaseOut}))
            }
          }.width(24).height(24).borderRadius(12)
            .border({width:this.selected.includes(i.id)?0:1.6,color:$r('app.color.secondary')})
            .backgroundColor(this.selected.includes(i.id)?FILL:Color.Transparent)
            .animation({duration:this.vm.motion(150),curve:Curve.EaseOut})
          Glyph({icon:i.kind==='COURSE'?$r('app.media.ic_cap'):$r('app.media.ic_calendar'),tint:INK,px:21})
          Column({space:4}) {
            Text(i.title).fontSize(17).fontWeight(FontWeight.Medium).fontColor(TEXT)
              .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
            Text(this.detailText(i)).fontSize(13).fontColor(SUB)
              .maxLines(3).textOverflow({overflow:TextOverflow.Ellipsis})
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        }.width('100%').alignItems(VerticalAlign.Center)
        ForEach(i.pendingCourses ?? [],(r:PendingCourse)=>{
          Column({space:4}) {
            Text(courseHint(r)+' · '+weekHint(r)).fontSize(14).fontColor(TEXT).width('100%')
            if (r.teacher || r.location) {
              Text([r.teacher,r.location].filter(v=>!!v).join(' · ')).fontColor(SUB).fontSize(13).width('100%')
            }
          }.width('100%').padding({left:35})
        },(r:PendingCourse)=>JSON.stringify(r))
        if (i.location && !i.pendingCourses?.length) {
          Text(i.location).fontColor(SUB).fontSize(14).width('100%').padding({left:35})
        }
        Text(this.reason(i)).fontSize(14).fontColor(INK).width('100%').padding({left:35})
      }.width('100%').padding({left:14,right:16,top:14,bottom:14})
        .backgroundColor(this.selected.includes(i.id)?TINT:CARD).borderRadius(18)
        .border({width:1.5,color:this.selected.includes(i.id)?BLUE:Color.Transparent})
        .animation({duration:this.vm.motion(160),curve:Curve.EaseOut})
        .accessibilityGroup(true)
        .accessibilityText((this.selected.includes(i.id)?'已选择，':'未选择，')+i.title+'，'+this.detailText(i)+'，'+this.reason(i))
        .accessibilityRole(AccessibilityRoleType.BUTTON)
        .onClick(()=>this.togglePick(i.id))
    } else {
      Column({space:7}) {
        MenuLine({title:i.title,detail:this.detailText(i),
          icon:i.kind==='COURSE'?$r('app.media.ic_cap'):$r('app.media.ic_calendar'),press:()=>this.vm.go('detail',i.id)})
        ForEach(i.pendingCourses ?? [],(r:PendingCourse)=>{
          Column({space:4}) {
            Text(courseHint(r)+' · '+weekHint(r)).fontSize(14).fontColor(TEXT).width('100%')
            if (r.teacher || r.location) {
              Text([r.teacher,r.location].filter(v=>!!v).join(' · ')).fontColor(SUB).fontSize(13).width('100%')
            }
          }.width('100%').padding({left:16,right:16,bottom:4}).onClick(()=>this.vm.go('edit',i.id,r.id))
        },(r:PendingCourse)=>JSON.stringify(r))
        if (i.location && !i.pendingCourses?.length) {
          Text(i.location).fontColor(SUB).fontSize(14).width('100%').padding({left:16,right:16})
        }
        Text(this.reason(i)).fontSize(14).fontColor(INK).width('100%').padding({left:16,right:16})
        Row({space:4}) {
          Button(this.ignored?'恢复提示':'忽略').height(48).fontSize(14).fontColor(SUB).backgroundColor(CARD)
            .onClick(()=>this.hide([i.id]))
          Blank()
          Button('编辑').height(48).fontSize(14).fontColor(SUB).backgroundColor(CARD)
            .onClick(()=>this.vm.go('edit',i.id,i.pendingCourses?.[0]?.id ?? ''))
          Button('与 AI 补全').height(48).fontSize(14).fontColor(INK).backgroundColor(TINT)
            .onClick(()=>this.flow.supplement(i.id))
        }.width('100%').padding({left:4,right:12,top:2})
      }.padding({bottom:12}).width('100%').backgroundColor(CARD).borderRadius(18)
        .gesture(LongPressGesture({repeat:false}).onAction(()=>this.enterSelection(i.id)))
    }
  }

  build() {
    Column() {
      if (this.inSelection) {
        Row({space:4}) {
          Button('取消').backgroundColor(Color.Transparent).fontColor(SUB)
            .fontSize(16).height(48).padding({left:10,right:10})
            .onClick(()=>this.exitSelection())
          Text(this.selected.length?'已选 '+this.selected.length+' 项':'选择日程')
            .fontSize(19).minFontSize(15).maxFontSize(19).maxFontScale(1.35)
            .fontColor(TEXT).fontWeight(FontWeight.Bold).layoutWeight(1)
            .textAlign(TextAlign.Center).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
          Button(this.allSelected?'取消全选':'全选').backgroundColor(Color.Transparent).fontColor(INK)
            .fontSize(16).height(48).padding({left:10,right:10})
            .onClick(()=>this.toggleAll())
        }.padding({left:6,right:10}).width('100%').constraintSize({minHeight:58}).backgroundColor(BG)
      } else {
        PageBar({vm:this.vm,title:'信息待定',
          actionText:this.items.length?'选择':'',
          enabledAction:!this.flow.busy,
          action:()=>this.enterSelection()})
        if (this.hiddenCount || this.ignored) {
          Row({space:8}) {
            this.tabChip('待补充',this.activeCount,false)
            this.tabChip('已忽略',this.hiddenCount,true)
          }.width('100%').padding({left:20,right:20,bottom:10})
        }
      }
      Scroll() {
        Column({space:12}) {
          if (this.items.length) {
            if (this.inSelection) {
              Text('点选需要处理的日程，可一起补充、'+(this.ignored?'恢复提示':'忽略')+'或删除')
                .fontSize(13).fontColor(SUB).lineHeight(19).width('100%').padding({left:4,right:4})
            } else {
              Row({space:12}) {
                Image($r('app.media.spark')).width(32).height(32)
                Column({space:5}) {
                  Text(this.ignored?'只隐藏补全提示':'已保存 '+this.items.length+' 项日程')
                    .fontSize(16).fontWeight(FontWeight.Medium).fontColor(TEXT).width('100%')
                  Text(this.ignored?'日程仍在，已有的时间标记和提醒照常生效。':
                    guidanceFor(this.vm.schedule,this.items[0]).effect+' 可以告诉 AI “'+guidanceFor(this.vm.schedule,this.items[0]).example+'”。')
                    .fontSize(13).fontColor(SUB).lineHeight(20).width('100%')
                }.layoutWeight(1)
              }.padding(16).width('100%').backgroundColor(TINT).borderRadius(18)
            }
            ForEach(this.items,(i:Item)=>{this.card(i)},(i:Item)=>i.id+'-'+i.revision+'-'+this.ignored)
            if (this.items.length>1 && !this.inSelection) {
              Button(this.ignored?'全部恢复提示':'忽略本页全部提示').height(48).fontColor(SUB).fontSize(14)
                .backgroundColor(Color.Transparent).onClick(()=>this.hide(this.items.map((i:Item)=>i.id)))
            }
          } else { Empty({title:this.ignored?'没有已忽略的事项':'没有待补充的信息',
            info:this.ignored?'可以切回「待补充」查看需要补全的日程。':
              this.hiddenCount?'可切换到「已忽略」查看和恢复提示。':'之后导入缺少信息的日程，会在这里汇总。'}) }
        }.width('100%').padding({left:20,right:20,bottom:16}).enabled(!this.flow.busy)
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      if (this.inSelection) {
        Row({space:10}) {
          this.batchAction(
            this.flow.busy?'读取中':'AI 补全',
            $r('app.media.ic_edit'),
            Color.White,
            FILL,
            ()=>this.supplementSelected(),
            !!this.flow.busy
          )
          this.batchAction(
            this.ignored?'恢复提示':'忽略',
            this.ignored?$r('app.media.ic_undo'):$r('app.media.ic_minus'),
            TEXT,
            SOFT,
            ()=>this.hide(this.selected,true)
          )
          this.batchAction(
            '删除',
            $r('app.media.ic_trash'),
            DANGER,
            $r('app.color.rose'),
            ()=>this.removeSelected()
          )
        }.width('100%').padding({left:16,right:16,top:10,bottom:12})
          .backgroundColor($r('app.color.overlay')).border({color:LINE,width:{top:0.5}})
      } else if (this.items.length>1 && !this.ignored) {
        MainButton({label:'一次补充多项信息',loading:!!this.flow.busy,press:()=>this.flow.supplement()})
          .padding({left:20,right:20,top:8,bottom:12})
      }
    }.height('100%').width('100%').backgroundColor(BG)
  }
}
