import { Model } from '../app/Model'
import { State } from '../domain/State'
import { ImportFlow } from '../app/ImportFlow'
import { Notice, inbox } from '../domain/Inbox'
import { dateTime, duration } from '../domain/Views'
import { MINUTE } from '../domain/Time'
import { FILL, BG, CARD, INK, TEXT, SUB, BLUE, TINT, DANGER, Glyph, Empty, MenuLine, PageBar } from './Kit'

@ComponentV2
export struct Reminders {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local unreadOnly:boolean=false
  @Computed
  get all():Notice[] {return inbox(this.vm.data,this.vm.drafts,this.vm.changes,this.vm.now)}
  @Computed
  get displayed():Notice[] {return this.unreadOnly?this.all.filter(n=>!n.read):this.all}

  async mark(rows:Notice[]):Promise<void> {
    const ids=rows.map(n=>n.id)
    if (!ids.length) return
    try {
      await this.vm.local((state:State)=>{
        state.options.readIds=Array.from(new Set((state.options.readIds ?? []).concat(ids))).slice(-800)
        for (const r of state.reminders) {
          if(ids.includes('r:'+r.id+':'+r.revision))r.readAt=Date.now()
        }
      })
    } catch(e){this.vm.failure(e as Error)}
  }
  async visit(n:Notice):Promise<void> {
    await this.mark([n])
    if(n.dest==='draft'){
      await this.flow.save()
      const d=this.vm.drafts.find(x=>x.id===n.target)
      if (!d) {this.vm.notify('草稿已处理');return}
      this.flow.load(d)
      this.vm.go('import')
      if (d.status==='READY' && d.draft) this.vm.go('preview')
    } else this.vm.go(n.dest,n.target,n.slot)
  }

  @Builder
  reminder(row:Notice) {
    Row({space:12}) {
      Column({space:6}) {
        Text(dateTime(row.at,this.vm.zone).split(' ')[1]).fontSize(18).fontWeight(FontWeight.Bold)
          .fontColor(row.priority?DANGER:INK)
        Text(dateTime(row.at,this.vm.zone).split(' ')[0]).fontSize(12).fontColor(SUB)
      }.width(72).height(72).justifyContent(FlexAlign.Center).borderRadius(16).backgroundColor(row.priority?$r('app.color.rose'):TINT)
      Column({space:5}) {
        Text(row.title).fontSize(16).fontWeight(FontWeight.Bold).fontColor(TEXT)
        Text(row.detail).fontSize(13).lineHeight(19).fontColor(SUB)
        if (row.at>this.vm.now && row.at-this.vm.now<1440*MINUTE) {
          Text('还有 '+duration(Math.ceil((row.at-this.vm.now)/MINUTE))).fontSize(12).fontColor(INK)
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      if(!row.read){Circle({width:8,height:8}).fill(BLUE)}
      Glyph({icon:$r('app.media.ic_next'),tint:SUB,px:15})
    }.width('100%').padding(14).backgroundColor(CARD).borderRadius(18).onClick(()=>this.visit(row))
      .accessibilityGroup(true)
  }
  build() {
    Column({space:8}) {
      PageBar({vm:this.vm,title:'提醒中心',actionText:'全部已读',action:()=>this.mark(this.all)})
      MenuLine({title:this.vm.notifications && this.vm.systemReminders?'系统提醒':'应用内提醒',detail:this.vm.notificationNote,icon:$r('app.media.ic_bell'),press:()=>this.vm.go('settings','notifications')})
        .backgroundColor(CARD).borderRadius(16).margin({left:20,right:20})
      Row({space:8}) {
        Button('全部 '+this.all.length).fontSize(14).height(40).fontColor(this.unreadOnly?INK:Color.White)
          .backgroundColor(this.unreadOnly?CARD:FILL).onClick(()=>{this.unreadOnly=false})
        Button('未读 '+this.all.filter(n=>!n.read).length).fontSize(14).height(40).fontColor(this.unreadOnly?Color.White:INK)
          .backgroundColor(this.unreadOnly?FILL:CARD).onClick(()=>{this.unreadOnly=true})
      }.padding({left:20,top:6,bottom:6}).width('100%')
      if (!this.displayed.length) { Empty({title:'暂无提醒',icon:$r('app.media.ic_bell')}) }
      List({space:12}) {
        Repeat<Notice>(this.displayed).each((row:RepeatItem<Notice>)=>{
          ListItem(){this.reminder(row.item)}
        }).key((n:Notice)=>n.id+'-'+n.read+'-'+n.detail).virtualScroll()
      }.width('100%').padding({left:20,right:20,bottom:18}).layoutWeight(1).scrollBar(BarState.Off)
    }.height('100%').width('100%').backgroundColor(BG)
  }
}
