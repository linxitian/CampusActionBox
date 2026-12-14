import { ChatTurn } from '../domain/Contracts'
import { CARD, INK, TEXT, SUB, FILL, TINT } from './Kit'

@ComponentV2
export struct Chat {
  @Require @Param turns:ChatTurn[]
  @Param waiting:string=''
  @Param suggestion:string=''
  @Param compact:boolean=false
  @Event clear:()=>void=()=>{}
  @Event repeat:(message:string)=>void=()=>{}
  private messages:Scroller=new Scroller()

  @Builder
  pair(value:ChatTurn) {
    Row() {
      Blank()
      Text(value.user).constraintSize({maxWidth:'86%',minHeight:48}).fontSize(15).lineHeight(22).fontColor(Color.White)
        .padding({left:14,right:14,top:10,bottom:10}).backgroundColor(FILL)
        .borderRadius({topLeft:18,topRight:18,bottomLeft:18,bottomRight:5})
        .copyOption(CopyOptions.LocalDevice).onClick(()=>this.repeat(value.user))
    }.width('100%')
    Row({space:7}) {
      Image($r('app.media.spark')).width(23).height(23).margin({top:9})
      Text(value.assistant).fontSize(15).lineHeight(23).fontColor(TEXT)
        .padding({left:14,right:14,top:11,bottom:11}).backgroundColor(this.compact?TINT:CARD)
        .constraintSize({maxWidth:'88%'}).copyOption(CopyOptions.LocalDevice)
        .borderRadius({topLeft:5,topRight:18,bottomLeft:18,bottomRight:18})
    }.width('100%').alignItems(VerticalAlign.Top)
  }
  build() {
    Column({space:8}) {
      Row() {
        Text('记住最近 12 轮 · 点自己的消息可再编辑').fontColor(SUB).fontSize(12).layoutWeight(1)
        if(this.turns.length) {
          Button('清空对话').height(48).fontColor(INK).fontSize(13).backgroundColor(Color.Transparent)
            .enabled(!this.waiting).onClick(()=>this.clear())
        }
      }.width('100%')
      Scroll(this.messages) {
        Column({space:13}) {
          if(!this.turns.length && !this.waiting) {
            Row({space:9}) {
              Image($r('app.media.spark')).width(26).height(26)
              Text(this.suggestion || '可以直接说出想补充的信息，或问我为什么这样安排。')
                .fontColor(TEXT).fontSize(15).lineHeight(23).layoutWeight(1)
            }.padding(15).backgroundColor(this.compact?TINT:CARD).width('100%').borderRadius(18)
          }
          ForEach(this.turns,(v:ChatTurn)=>{this.pair(v)},(v:ChatTurn,j:number)=>j+JSON.stringify(v))
          if(this.waiting) {
            this.pair({user:this.waiting,assistant:'正在结合前面的内容调整…'})
          }
        }.width('100%').padding({bottom:10}).onAreaChange((_:Area,area:Area)=>{
          if(Number(area.height)>0)this.messages.scrollEdge(Edge.Bottom)
        })
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
    }.width('100%').height('100%')
  }
}
