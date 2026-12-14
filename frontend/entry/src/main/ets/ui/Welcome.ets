import { Model, action } from '../app/Model'
import { State } from '../domain/State'
import { setupLimits } from '../domain/Setup'
import { duration } from '../domain/Views'
import { BG, CARD, INK, SUB, TEXT, TINT, FILL, DANGER, MenuLine, MainButton } from './Kit'

@ComponentV2
export struct Welcome {
  @Require @Param vm:Model
  @Local daily:number=360
  @Local length:number=60
  @Local rest:number=10
  @Local working:boolean=false
  @Local error:string=''

  aboutToAppear():void {
    const p=this.vm.schedule.preferences
    this.daily=p.maxDailyTaskMinutes
    this.length=p.preferredSessionMinutes
    this.rest=p.breakMinutes
  }

  async finish(skip:boolean=false):Promise<void> {
    if(this.working)return
    this.working=true
    try {
      const p=this.vm.schedule.preferences
      if(skip || (p.maxDailyTaskMinutes===this.daily && p.preferredSessionMinutes===this.length &&
        p.breakMinutes===this.rest)) {
        await this.vm.local((state:State)=>{state.options.setupFinished=true})
      } else {
        const a=action(this.vm.data,'PREFERENCES','已设置学习节奏','','PREFERENCE_CHANGED')
        const saved=await this.vm.commit(a,(state:State)=>setupLimits(state,this.daily,this.length,this.rest),false)
        if(!saved) {
          this.error=this.vm.toast || '设置未保存，请稍后重试'
          return
        }
      }
      this.vm.back()
      if(!skip)this.vm.notify('已保存，可以开始导入日程了')
    } catch(err) {this.error=(err as Error).message}
    finally {this.working=false}
  }

  selected(group:number):number {return group===0?this.daily:group===1?this.length:this.rest}

  choose(group:number,value:number):void {
    if(group===0)this.daily=value
    else if(group===1)this.length=value
    else this.rest=value
  }

  @Builder
  choice(label:string,options:number[],group:number) {
    Column({space:8}) {
      Row() {
        Text(label).fontSize(15).fontColor(TEXT).layoutWeight(1)
        Text(duration(this.selected(group))).fontSize(14).fontColor(SUB)
      }.width('100%')
      Row({space:6}) {
        ForEach(options,(n:number)=>{
          Button(duration(n)).layoutWeight(1).height(48).borderRadius(12).fontSize(14)
            .backgroundColor(this.selected(group)===n?FILL:TINT).fontColor(this.selected(group)===n?Color.White:INK).onClick(()=>this.choose(group,n))
        },(n:number)=>label+n+'-'+this.selected(group))
      }.width('100%')
    }.width('100%')
  }

  build() {
    Column() {
      Row() {
        Text('开始使用').fontWeight(FontWeight.Bold).fontSize(22).fontColor(TEXT).layoutWeight(1)
        Button('跳过').height(48).fontSize(16).backgroundColor(Color.Transparent).fontColor(INK)
          .onClick(()=>this.finish(true))
      }.width('100%').padding({left:20,right:8}).height(58)
      Scroll() {
        Column({space:14}) {
          Stack({alignContent:Alignment.BottomEnd}) {
            Image($r('app.media.campus')).width('40%').height(100).objectFit(ImageFit.Contain).opacity($r('app.float.campus_alpha')).hitTestBehavior(HitTestMode.None)
            Column({space:9}) {
              Image($r('app.media.spark')).width(31).height(31)
              Text('校园行动箱').fontSize(23).fontWeight(FontWeight.Bold).fontColor(TEXT)
              Text('先记下要做的事，时间可以以后再补。').fontSize(14).lineHeight(21).fontColor(SUB).width('64%')
            }.alignItems(HorizontalAlign.Start).width('100%').padding(16)
          }.width('100%').borderRadius(22).clip(true)
            .linearGradient({angle:38,colors:[[$r('app.color.ice'),0],[$r('app.color.frost'),0.5],[$r('app.color.sky'),1]]})
          Column({space:14}) {
            Text('选择学习节奏').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%')
            this.choice('每天安排任务上限',[120,240,360],0)
            this.choice('理想专注时长',[25,45,60],1)
            this.choice('任务之间休息',[5,10,15],2)
          }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
          Text('按需设置，之后也能在「我的」里修改').fontSize(14).fontColor(SUB).width('100%')
          Column() {
            MenuLine({title:'学期与节次',detail:this.vm.schedule.semesters.length?'已添加学期':'有课表时再填，也能在导入时告诉 AI',
              icon:$r('app.media.ic_cap'),press:()=>this.vm.go('settings','term')})
            MenuLine({title:'提醒设置',detail:'选择提前多久提醒，按需开启通知',icon:$r('app.media.ic_bell'),
              press:()=>this.vm.go('settings','notifications')})
            MenuLine({title:'AI 服务',detail:this.vm.client.configured()?'已配置，可识别、拆解和规划':'未连接时也能直接保存日程',
              icon:$r('app.media.ic_layers'),press:()=>this.vm.go('settings','connection')})
          }.width('100%').backgroundColor(CARD).borderRadius(18)
        }.width('100%').padding({left:20,right:20,bottom:20})
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      if (this.error) {Text(this.error).fontSize(14).fontColor(DANGER).width('92%')}
      MainButton({label:'保存并开始',loading:this.working,press:()=>this.finish()})
        .padding({left:20,right:20,top:8,bottom:12})
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
