import { Privacy, SourceInfo } from '../ui/Privacy'
import { fileUri } from '@kit.CoreFileKit'
import { launch } from '../app/Launch'
import { ImportFlow } from '../app/ImportFlow'
import { Welcome } from '../ui/Welcome'
import { ImportPage } from '../ui/ImportPage'
import { CourseChange } from '../ui/CourseChange'
import { Preview } from '../ui/Preview'
import { Editor } from '../ui/Editor'
import { Settings } from '../ui/Settings'
import { TermPage, PreferencePage } from '../ui/PreferencePage'
import { Reminders } from '../ui/Reminders'
import { Quick } from '../ui/Quick'
import { Detail } from '../ui/Detail'
import { Plan, History, Changes } from '../ui/Records'
import { PageBar } from '../ui/Kit'
import { Model, Route } from '../app/Model'
import { Untimed } from '../ui/Untimed'
import { Timetable } from '../ui/Timetable'
import { Profile } from '../ui/Profile'
import { Tasks } from '../ui/Tasks'
import { Today } from '../ui/Today'
import { BG, CARD, TEXT, SUB, BLUE, INK, LINE, Glyph, MainButton } from '../ui/Kit'

@Entry
@ComponentV2
struct Index {
  @Local vm:Model=new Model()
  @Local flow:ImportFlow=new ImportFlow(this.vm)

  aboutToAppear():void {
    this.vm.init(this.getUIContext()).then(()=>launch.connect(this.vm,this.flow))
  }
  aboutToDisappear():void { this.vm.close() }

  @Builder
  quickPanel() {
    Quick({vm:this.vm,flow:this.flow})
  }

  @Builder
  destination(name:string,param:Route) {
    NavDestination() {
      if (name==='welcome') { Welcome({vm:this.vm}) }
      else if (name==='import') { ImportPage({vm:this.vm,flow:this.flow,focus:param.id}) }
      else if (name==='editCalendar') { TermPage({vm:this.vm,flow:this.flow}) }
      else if (name==='settings' && param.id==='term') { TermPage({vm:this.vm}) }
      else if (name==='settings' && (param.id==='schedule'||param.id==='study')) {
        PreferencePage({vm:this.vm,focus:param.id})
      }
      else if (name==='settings' && param.id==='privacy') { Privacy({vm:this.vm,flow:this.flow}) }
      else if (name==='settings') { Settings({vm:this.vm,route:param}) }
      else if (name==='preview') { Preview({vm:this.vm,flow:this.flow}) }
      else if (name==='courseChange') { CourseChange({vm:this.vm,flow:this.flow,route:param}) }
      else if (name==='editDraft') { Editor({vm:this.vm,flow:this.flow,route:param}) }
      else if (name==='edit') { Editor({vm:this.vm,route:param}) }
      else if (name==='reminders') { Reminders({vm:this.vm,flow:this.flow}) }
      else if (name==='image') {
        Column() {
          PageBar({vm:this.vm,title:'查看图片'})
          Image(fileUri.getUriFromPath(param.id)).objectFit(ImageFit.Contain).width('100%').layoutWeight(1)
        }.width('100%').height('100%')
      }
      else if (name==='untimed') { Untimed({vm:this.vm,flow:this.flow}) }
      else if (name==='detail') { Detail({vm:this.vm,route:param,flow:this.flow}) }
      else if (name==='plan') { Plan({vm:this.vm,route:param,propose:(ids:string[],text:string)=>this.flow.whole(ids,text,param.id),flow:this.flow}) }
      else if (name==='history') { History({vm:this.vm,route:param}) }
      else if (name==='changes') { Changes({vm:this.vm,route:param}) }
      else if (name==='source') { SourceInfo({vm:this.vm,route:param}) }
    }.hideTitleBar(true).backgroundColor(BG)
    .onBackPressed(()=>{
      if(name==='settings' && (param.id==='study'||param.id==='schedule'))return this.vm.guardPreferenceBack?.() ?? false
      if(name==='untimed')return this.vm.guardUntimedBack?.() ?? false
      return false
    })
  }

  @Builder
  nav(index:number,label:string,icon:Resource) {
    Column({space:4}) {
      Glyph({icon:icon,px:23,tint:this.vm.tab===index?BLUE:SUB})
      Text(label).fontSize(12).fontWeight(this.vm.tab===index?FontWeight.Bold:FontWeight.Medium)
        .fontColor(this.vm.tab===index?INK:SUB)
    }.constraintSize({minHeight:60}).padding({top:6,bottom:6}).layoutWeight(1).justifyContent(FlexAlign.Center)
      .accessibilityGroup(true).accessibilityText(label+(this.vm.tab===index?'，已选择':'')).onClick(()=>this.vm.select(index))
  }

  build() {
    Stack({alignContent:Alignment.Bottom}) {
      if (this.vm.ready) {
        Navigation(this.vm.path) {
          Column() {
            Stack() {
              Today({vm:this.vm,beginImport:()=>this.flow.beginImport()}).visibility(this.vm.tab===0?Visibility.Visible:Visibility.Hidden)
              Tasks({vm:this.vm}).visibility(this.vm.tab===1?Visibility.Visible:Visibility.Hidden)
              Timetable({vm:this.vm}).visibility(this.vm.tab===2?Visibility.Visible:Visibility.Hidden)
              Profile({vm:this.vm}).visibility(this.vm.tab===3?Visibility.Visible:Visibility.Hidden)
            }.layoutWeight(1).width('100%')
            Row() {
              this.nav(0,'今日',$r('app.media.ic_home'))
              this.nav(1,'任务',$r('app.media.ic_task'))
              this.nav(2,'课表',$r('app.media.ic_calendar'))
              this.nav(3,'我的',$r('app.media.ic_person'))
            }.width('100%').backgroundColor($r('app.color.overlay'))
            .border({color:LINE,width:{top:0.5}}).padding({left:4,right:4})
          }.width('100%').height('100%').backgroundColor(BG)
        }.mode(NavigationMode.Stack).hideTitleBar(true).hideToolBar(true)
        .navDestination(this.destination).width('100%').height('100%')
      } else {
        Column({space:16}) {
          if (this.vm.error) {
            Text(this.vm.error).fontColor(TEXT)
            MainButton({label:'重试',press:()=>this.vm.init(this.getUIContext())})
          } else { LoadingProgress().width(40).height(40).color(BLUE) }
        }.justifyContent(FlexAlign.Center).padding(24).height('100%').width('100%')
      }
      if (this.vm.toast) {
        Row({space:6}) {
          Text(this.vm.toast).fontColor(Color.White).fontSize(15).maxLines(4).layoutWeight(1)
          if (this.vm.noticeKey) {
            Button(this.vm.noticeKey==='untimed'?'去补充':this.vm.noticeKey==='drafts'?'查看':'详情').height(48).fontSize(14).backgroundColor(Color.Transparent).fontColor(Color.White)
              .onClick(()=>{
                if(this.vm.noticeKey==='drafts')this.vm.go('import','drafts')
                else if(this.vm.noticeKey==='untimed')this.vm.go('untimed')
                else this.vm.go('changes',this.vm.noticeKey)
                this.vm.toast=''
              })
          }
          if (this.vm.undoId) {
            Button('撤销').backgroundColor(Color.Transparent).fontColor($r('app.color.toast_action')).height(48)
              .onClick(()=>this.vm.undo(this.vm.undoId))
          }
        }.width('90%').constraintSize({minHeight:52}).padding({left:18,right:12,top:4,bottom:4})
          .borderRadius(18).backgroundColor($r('app.color.toast_bg')).border({width:0.8,color:$r('app.color.toast_stroke')})
          .shadow({radius:14,offsetY:4,color:'#1F000000'}).margin({bottom:this.vm.tab===0 && !this.vm.path.size()?156:78})
          .transition(TransitionEffect.OPACITY.combine(TransitionEffect.translate({y:14})).animation({duration:this.vm.motion(200)}))
      }
    }.width('100%').height('100%').backgroundColor(BG)
    .bindSheet($$this.vm.showQuick,this.quickPanel(),{
      height:'80%',detents:['72%','92%'],dragBar:true,showClose:false,backgroundColor:CARD,
      onDisappear:()=>{this.vm.showQuick=false}
    })
  }
}
