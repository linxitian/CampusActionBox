import { Model } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { State } from '../domain/State'
import { Item, PendingCourse } from '../domain/Contracts'
import { courseHint, guidanceFor, hidePending, pendingItems, timeHint, weekHint } from '../domain/Pending'
import { BG, CARD, TEXT, SUB, INK, TINT, MainButton, MenuLine, PageBar, Empty } from './Kit'

@ComponentV2
export struct Untimed {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local ignored:boolean=false

  @Computed
  get items():Item[] {
    const ids=this.vm.data.options.hiddenPending ?? []
    return pendingItems(this.vm.schedule).filter(i=>ids.includes(i.id)===this.ignored)
  }
  @Computed
  get hiddenCount():number {
    return pendingItems(this.vm.schedule).filter(i=>this.vm.data.options.hiddenPending?.includes(i.id)).length
  }
  async hide(ids:string[]):Promise<void> {
    const hide=!this.ignored
    try {
      await this.vm.local((state:State)=>hidePending(state,ids,hide))
      this.vm.notify(hide?'已忽略补全，日程保留。可在「已忽略」恢复。':'已恢复补全提示')
    } catch(err) {this.vm.failure(err as Error)}
  }
  reason(i:Item):string {
    const g=guidanceFor(this.vm.schedule,i)
    return i.kind==='FLEXIBLE' || i.kind==='PROJECT'?'尚未参与自动规划':'待补充 · '+g.missing
  }

  @Builder
  card(i:Item) {
    Column({space:7}) {
      MenuLine({title:i.title,detail:i.pendingTime?timeHint(i.pendingTime):'共 '+i.pendingCourses?.length+' 个课次',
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
        Button(this.ignored?'恢复提示':'忽略').height(40).fontSize(14).fontColor(SUB).backgroundColor(CARD)
          .onClick(()=>this.hide([i.id]))
        Blank()
        Button('编辑').height(40).fontSize(14).fontColor(SUB).backgroundColor(CARD)
          .onClick(()=>this.vm.go('edit',i.id,i.pendingCourses?.[0]?.id ?? ''))
        Button('与 AI 补全').height(40).fontSize(14).fontColor(INK).backgroundColor(TINT)
          .onClick(()=>this.flow.supplement(i.id))
      }.width('100%').padding({left:4,right:12,top:2})
    }.padding({bottom:12}).width('100%').backgroundColor(CARD).borderRadius(18)
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:this.ignored?'已忽略':'信息待定',
        actionText:this.ignored?'返回列表':this.hiddenCount?'已忽略 '+this.hiddenCount:'',
        action:()=>{this.ignored=!this.ignored}})
      Scroll() {
        Column({space:12}) {
          if (this.items.length) {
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
            ForEach(this.items,(i:Item)=>{this.card(i)},(i:Item)=>i.id+'-'+i.revision+'-'+this.ignored)
            if (this.items.length>1) {
              Button(this.ignored?'全部恢复提示':'忽略本页全部提示').height(42).fontColor(SUB).fontSize(14)
                .backgroundColor(Color.Transparent).onClick(()=>this.hide(this.items.map((i:Item)=>i.id)))
            }
          } else { Empty({title:this.ignored?'没有已忽略的事项':'没有待补充的信息',
            info:this.hiddenCount?'可通过右上角查看和恢复已忽略的提示。':'之后导入缺少信息的日程，会在这里汇总。'}) }
        }.width('100%').padding({left:20,right:20,bottom:16}).enabled(!this.flow.busy)
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      if (this.items.length>1 && !this.ignored) {
        MainButton({label:'一次补充多项信息',loading:!!this.flow.busy,press:()=>this.flow.supplement()})
          .padding({left:20,right:20,top:8,bottom:12})
      }
    }.height('100%').width('100%').backgroundColor(BG)
  }
}
