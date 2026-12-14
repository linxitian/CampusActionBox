import { pendingItems } from '../domain/Pending'
import { Model } from '../app/Model'
import { Totals, totals } from '../domain/Views'
import { RootHeading, GUTTER, SECTION_GAP, BG, CARD, TEXT, SUB, LINE, BLUE, INK, DANGER, MenuLine, IconButton, Metric } from './Kit'

@ComponentV2
export struct Trend {
  @Require @Param vm:Model
  @Param period:number=7
  @Local chartW:number=280
  @Computed
  get stats():Totals { return totals(this.vm.data,this.vm.now,this.period) }
  @Computed
  get peak():number { return Math.max(2,...this.stats.trend) }
  valueY(n:number):number { return 100-76*n/this.peak }
  valueX(i:number):number { return 10+(this.chartW-20)*i/(this.period-1) }

  build() {
    Column({space:10}) {
      Row({space:10}) {
        Text('近 '+this.period+' 天完成趋势').fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT)
          .layoutWeight(1).maxLines(2).minFontSize(14).maxFontSize(17).maxFontScale(1.45)
        Text('完成 '+this.stats.trend.reduce((sum:number,n:number)=>sum+n,0)+' 项').fontSize(13).maxFontScale(1.4).fontColor(SUB)
      }.width('100%')
      Row() {
        Column() {
          Text(String(this.peak)).fontSize(11).fontColor(SUB)
          Blank()
          Text('0').fontSize(11).fontColor(SUB)
        }.height(96).margin({top:15}).width(26).alignItems(HorizontalAlign.Start)
        Stack({alignContent:Alignment.TopStart}) {
          ForEach([24,43,62,81,100],(y:number)=>{
            Divider().color(LINE).strokeWidth(0.5).position({x:0,y:y})
          })
          ForEach(this.stats.trend,(n:number,i:number)=>{
            if(i>0) {
              Line().width(this.chartW).height(110)
              .startPoint([this.valueX(i-1),this.valueY(this.stats.trend[i-1])])
              .endPoint([this.valueX(i),this.valueY(n)]).stroke(BLUE).strokeWidth(1.8)
            }
            if (this.period===7 || n>0) {
              Circle({width:7,height:7}).fill(i===this.period-1?BLUE:CARD).stroke(BLUE).strokeWidth(1.5)
                .position({x:this.valueX(i)-3.5,y:this.valueY(n)-3.5})
            }
            if (n>0 && this.period===7) {
              Text(String(n)).fontSize(11).fontColor(INK).width(30).maxLines(1).maxFontScale(1.35).textAlign(TextAlign.Center)
                .position({x:this.valueX(i)-15,y:Math.max(0,this.valueY(n)-23)})
            }
            if (this.period===7 || i%5===0) {
              Text(this.stats.labels[i]).fontSize(11).fontColor(SUB).width(30).maxLines(1).minFontSize(9).maxFontSize(11).maxFontScale(1.3).textAlign(TextAlign.Center)
                .position({x:this.valueX(i)-15,y:111})
            }
          },(n:number,i:number)=>this.chartW+'-'+i+'-'+n+'-'+this.stats.labels[i]+'-'+this.peak+'-'+(i?this.stats.trend[i-1]:0))
        }.layoutWeight(1).height(134).onAreaChange((oldArea:Area,area:Area)=>{this.chartW=Number(area.width)})
      }.width('100%').alignItems(VerticalAlign.Top).accessibilityGroup(true)
        .accessibilityText('最近完成数量 '+this.stats.trend.join('、'))
    }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
  }
}

@ComponentV2
export struct Profile {
  @Require @Param vm:Model

  @Builder
  banner() {
    Column() {
      Stack({alignContent:Alignment.BottomEnd}) {
        Image($r('app.media.campus')).width('34%').height(96).objectFit(ImageFit.Contain).opacity($r('app.float.campus_alpha'))
        Row({space:12}) {
          if (this.vm.data.options.avatar) {
            Image(this.vm.data.options.avatar).width(66).height(66).borderRadius(20).objectFit(ImageFit.Cover)
          } else {
            Image($r('app.media.cab_icon')).width(62).height(62).borderRadius(18)
          }
          Column({space:6}) {
            Text(this.vm.data.options.nickname).fontWeight(FontWeight.Bold).fontSize(22).minFontSize(16).maxFontSize(22).maxFontScale(1.4).fontColor(TEXT)
              .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            Text('编辑个人资料').fontSize(13).maxFontScale(1.4).fontColor(SUB)
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        }.width('100%').padding({left:16,right:'32%',top:16,bottom:16}).onClick(()=>this.vm.go('settings','profile'))
      }.width('100%')
      Row() {
        Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.all),caption:'累计完成'}).layoutWeight(1)
        Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.today),caption:'今日完成'}).layoutWeight(1)
        Metric({animate:!!this.vm.motion(1),value:String(this.vm.stats.week),caption:'本周完成'}).layoutWeight(1)
        Metric({animate:!!this.vm.motion(1),value:this.vm.stats.streak+' 天',caption:'连续活跃'}).layoutWeight(1)
      }.backgroundColor($r('app.color.overlay')).width('100%').padding({top:16,bottom:16})
        .borderRadius(18).onClick(()=>this.vm.go('history'))
    }.linearGradient({angle:38,colors:[[$r('app.color.ice'),0],[$r('app.color.frost'),0.6],[$r('app.color.sky'),1]]})
    .width('100%').borderRadius(24).clip(true)
  }

  build() {
    Column() {
      RootHeading({text:'我的',subtitle:'本月完成 '+this.vm.stats.month+' 项  ·  累计完成 '+this.vm.stats.steps+' 个步骤'}) {
        Stack({alignContent:Alignment.TopEnd}) {
          IconButton({icon:$r('app.media.ic_bell'),label:this.vm.unreadAlert?'提醒中心，有未读提醒':'提醒中心',press:()=>this.vm.go('reminders')})
          if (this.vm.unreadAlert) {
            Circle({width:8,height:8}).fill(DANGER).margin({top:9,right:9}).hitTestBehavior(HitTestMode.None)
          }
        }
      }
      Scroll() {
        Column({space:SECTION_GAP}) {
        this.banner()
        Trend({vm:this.vm}).onClick(()=>this.vm.go('history'))
        Column() {
          MenuLine({title:'完成记录',icon:$r('app.media.ic_chart'),tint:TEXT,press:()=>this.vm.go('history')})
          Divider().color(LINE).width('90%').strokeWidth(0.6)
          MenuLine({title:'学习与时间统计',icon:$r('app.media.ic_clock'),tint:TEXT,press:()=>this.vm.go('history','month')})
          Divider().color(LINE).width('90%').strokeWidth(0.6)
          MenuLine({title:'设置与个人偏好',icon:$r('app.media.ic_settings'),tint:TEXT,press:()=>this.vm.go('settings')})
        }.borderRadius(18).width('100%').backgroundColor(CARD)
        Column() {
          MenuLine({title:'信息待定',icon:$r('app.media.ic_clock'),tint:TEXT,
            badge:String(pendingItems(this.vm.schedule,this.vm.data.options.hiddenPending).length),press:()=>this.vm.go('untimed')})
          Divider().color(LINE).width('90%').strokeWidth(0.6)
          MenuLine({title:'时间规划',icon:$r('app.media.ic_layers'),tint:TEXT,press:()=>this.vm.go('plan')})
          Divider().color(LINE).width('90%').strokeWidth(0.6)
          MenuLine({title:'数据与隐私',icon:$r('app.media.ic_shield'),tint:TEXT,press:()=>this.vm.go('settings','privacy')})
          Divider().color(LINE).width('90%').strokeWidth(0.6)
          MenuLine({title:'关于校园行动箱',icon:$r('app.media.ic_info'),tint:TEXT,press:()=>this.vm.go('settings','about')})
        }.borderRadius(18).width('100%').backgroundColor(CARD)
      }.padding({left:GUTTER,right:GUTTER,bottom:24}).width('100%')
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
