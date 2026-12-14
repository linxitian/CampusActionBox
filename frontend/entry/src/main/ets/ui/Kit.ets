import { Model } from '../app/Model'
import { Item } from '../domain/Contracts'
import { pad } from '../domain/Time'

export const BG:Resource=$r('app.color.background')
export const CARD:Resource=$r('app.color.surface')
export const TEXT:Resource=$r('app.color.text')
export const SUB:Resource=$r('app.color.muted')
export const BLUE:Resource=$r('app.color.accent')
export const INK:Resource=$r('app.color.ink')
export const SOFT:Resource=$r('app.color.soft')
export const LINE:Resource=$r('app.color.divider')
export const TINT:Resource=$r('app.color.tint')
export const DANGER:Resource=$r('app.color.danger_text')
export const FILL:Resource=$r('app.color.action_fill')

@ComponentV2
export struct Glyph {
  @Require @Param icon: Resource
  @Param px: number=22
  @Param tint: ResourceColor=TEXT
  build() {
    Image(this.icon).width(this.px).height(this.px).colorFilter(this.tint)
      .objectFit(ImageFit.Contain).draggable(false).accessibilityLevel('no')
  }
}

@ComponentV2
export struct IconButton {
  @Require @Param icon: Resource
  @Require @Param label: string
  @Param tint: ResourceColor=TEXT
  @Param px: number=22
  @Param base: ResourceColor=Color.Transparent
  @Event press: ()=>void=()=>{}
  build() {
    Button({type:ButtonType.Circle}) {
      Glyph({icon:this.icon,tint:this.tint,px:this.px})
    }.width(48).height(48).backgroundColor(this.base).accessibilityText(this.label).onClick(()=>this.press())
  }
}

@ComponentV2
export struct PageBar {
  @Require @Param vm: Model
  @Require @Param title: string
  @Param actionText: string=''
  @Param enabledAction: boolean=true
  @Event action: ()=>void=()=>{}
  @Event onBack: ()=>void=()=>{}
  @Param interceptBack: boolean=false
  build() {
    Row({space:4}) {
      IconButton({icon:$r('app.media.ic_arrow'),label:'返回',press:()=>{
        if (this.interceptBack) this.onBack()
        else this.vm.back()
      }})
      Text(this.title).fontSize(21).minFontSize(16).maxFontSize(21).fontColor(TEXT).fontWeight(FontWeight.Bold).layoutWeight(1).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
      if (this.actionText) {
        Button(this.actionText).backgroundColor(Color.Transparent).fontColor(INK)
          .fontSize(16).height(48).constraintSize({minWidth:48,maxWidth:'44%'}).padding({left:10,right:10}).enabled(this.enabledAction)
          .onClick(()=>this.action())
      }
    }.padding({left:6,right:10}).width('100%').constraintSize({minHeight:58}).backgroundColor(BG)
  }
}

@ComponentV2
export struct MainButton {
  @Require @Param label:string
  @Param active:boolean=true
  @Param secondary:boolean=false
  @Param destructive:boolean=false
  @Param loading:boolean=false
  @Param icon:Resource|undefined=undefined
  @Event press:()=>void=()=>{}
  build() {
    Button({type:ButtonType.Normal}) {
      Row({space:8}) {
        if(this.loading) {
          LoadingProgress().color(this.secondary?INK:Color.White).width(20).height(20)
        } else if(this.icon) {
          Glyph({icon:this.icon,px:20,tint:this.secondary?INK:Color.White})
        }
        Text(this.label).fontSize(16).minFontSize(13).maxFontSize(16).maxLines(2).textAlign(TextAlign.Center).fontWeight(FontWeight.Medium)
          .fontColor(this.destructive?DANGER:this.secondary?INK:Color.White)
      }.justifyContent(FlexAlign.Center).width('100%')
    }.width('100%').height('auto').constraintSize({minHeight:50}).padding({left:8,right:8,top:9,bottom:9}).borderRadius(16)
    .backgroundColor(this.destructive?$r('app.color.rose'):this.secondary?TINT:FILL)
    .enabled(this.active && !this.loading).onClick(()=>this.press())
  }
}

@ComponentV2
export struct Empty {
  @Require @Param title:string
  @Param info:string=''
  @Param icon:Resource=$r('app.media.ic_calendar')
  build() {
    Column({space:9}) {
      Stack() {
        Glyph({icon:this.icon,px:28,tint:INK})
      }.width(56).height(56).backgroundColor(TINT).borderRadius(18).margin({bottom:4})
      Text(this.title).fontSize(17).fontColor(TEXT).fontWeight(FontWeight.Bold).textAlign(TextAlign.Center)
      if (this.info) {
        Text(this.info).fontSize(14).fontColor(SUB).textAlign(TextAlign.Center).lineHeight(22)
      }
    }.width('100%').padding({left:22,right:22,top:26,bottom:26})
  }
}

@ComponentV2
export struct MenuLine {
  @Require @Param title:string
  @Param icon:Resource=$r('app.media.ic_note')
  @Param detail:string=''
  @Param badge:string=''
  @Param tint:ResourceColor=INK
  @Param destructive:boolean=false
  @Param showArrow:boolean=true
  @Event press:()=>void=()=>{}
  build() {
    Row({space:13}) {
      Glyph({icon:this.icon,tint:this.destructive?DANGER:this.tint})
      Column({space:4}) {
        Text(this.title).fontSize(17).fontWeight(FontWeight.Medium).fontColor(this.destructive?DANGER:TEXT)
        if (this.detail) { Text(this.detail).fontSize(13).fontColor(SUB).maxLines(3).textOverflow({overflow:TextOverflow.Ellipsis}) }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      if (this.badge) {Text(this.badge).fontSize(14).fontColor(SUB)}
      if (this.showArrow) {Glyph({icon:$r('app.media.ic_next'),px:16,tint:SUB})}
    }.width('100%').constraintSize({minHeight:55}).padding({left:16,right:14,top:13,bottom:13})
    .onClick(()=>this.press()).accessibilityGroup(true).accessibilityText(this.title+' '+this.detail+' '+this.badge)
  }
}

@ComponentV2
export struct CircleAction {
  @Require @Param vm:Model
  @Require @Param item:Item
  @Param stepId:string=''
  @Param done:boolean=false
  @Local pressed:boolean=false
  @Computed
  get leaving():boolean {
    return this.vm.leaving.some(v=>v.itemId===this.item.id &&
      (v.stepId===this.stepId || (!this.stepId && v.tasks.length>0)))
  }
  @Computed
  get checked():boolean {return this.done || this.leaving}
  build() {
    Stack() {
      Stack() {
        if (this.checked) {
          Glyph({icon:$r('app.media.ic_check'),px:16,tint:Color.White})
            .transition(TransitionEffect.scale({x:0.5,y:0.5}).combine(TransitionEffect.OPACITY)
              .animation({duration:this.vm.motion(165),curve:Curve.EaseOut}))
        }
      }.width(24).height(24).borderRadius(12)
      .border({width:this.checked?0:1.6,color:$r('app.color.secondary')})
      .backgroundColor(this.checked?$r('app.color.success'):Color.Transparent)
      .scale({x:this.pressed?0.88:this.leaving?1.08:1,y:this.pressed?0.88:this.leaving?1.08:1})
      .animation({duration:this.vm.motion(180),curve:Curve.EaseOut})
    }.width(48).height(48).accessibilityGroup(true)
    .accessibilityText((this.done?'恢复':'完成')+this.item.title).accessibilityRole(AccessibilityRoleType.BUTTON)
    .onTouch((e:TouchEvent)=>{this.pressed=e.type===TouchType.Down})
    .onClick(()=>{
      if (this.leaving)return
      if (this.done) this.vm.restore(this.item.id,this.stepId)
      else this.vm.complete(this.item.id,this.stepId)
    })
  }
}

@ComponentV2
export struct SectionTitle {
  @Require @Param title:string
  @Param trailing:string=''
  @Param small:boolean=false
  @Event press:()=>void=()=>{}
  build() {
    Row() {
      Text(this.title).fontSize(this.small?18:22).fontColor(TEXT).fontWeight(FontWeight.Bold).layoutWeight(1)
      if (this.trailing) {
        Text(this.trailing).fontSize(14).fontColor(SUB).constraintSize({minWidth:48,maxWidth:'52%',minHeight:48}).textAlign(TextAlign.End).onClick(()=>this.press())
      }
    }.width('100%').alignItems(VerticalAlign.Center)
  }
}

@ComponentV2
export struct Metric {
  @Require @Param value:string
  @Require @Param caption:string
  @Param px:number=22
  @Param animate:boolean=true
  build() {
    Column({space:5}) {
      Text(this.value.length>=6?this.value.replace('小时','时').replace('分钟','分'):this.value)
        .width('100%').textAlign(TextAlign.Center).fontSize(this.px).fontColor(TEXT).fontWeight(FontWeight.Bold)
        .maxLines(1).minFontSize(10).maxFontSize(this.px).maxFontScale(this.value.length>=5?1.2:1.5)
        .contentTransition(this.animate?new NumericTextTransition({flipDirection:FlipDirection.DOWN,enableBlur:false}):undefined)
      Text(this.caption).fontSize(12).fontColor(SUB).minFontSize(10).maxFontSize(12).maxFontScale(1.4)
        .width('100%').maxLines(1).textAlign(TextAlign.Center)
    }.width('100%').accessibilityGroup(true).accessibilityText(this.caption+'，'+this.value)
  }
}

@ComponentV2
export struct EntryField {
  @Require @Param label:string
  @Param value:string=''
  @Param hint:string=''
  @Param numeric:boolean=false
  @Param secret:boolean=false
  @Param multiline:boolean=false
  @Param picker:string=''
  @Event change:(v:string)=>void=()=>{}
  stamp(date:Date,clock:boolean):string {
    const day=date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())
    return clock?day+' '+pad(date.getHours())+':'+pad(date.getMinutes()):day
  }
  pick():void {
    const ui=this.getUIContext()
    ui.getFocusController().clearFocus()
    const stamp=this.value.trim().replace(' ','T')
    const parsed=new Date(stamp.length===10?stamp+'T12:00:00':stamp)
    const selected=Number.isFinite(parsed.getTime())?parsed:new Date()
    const match=this.value.match(/^(\d{1,2})[:：](\d\d)$/)
    if(match)selected.setHours(Number(match[1]),Number(match[2]),0,0)
    if(this.picker==='clock' || this.picker==='periods') {
      ui.showTimePickerDialog({selected:selected,useMilitaryTime:true,onAccept:(v:TimePickerResult)=>{
        const left=pad(v.hour)+':'+pad(v.minute)
        if(this.picker==='clock') {this.change(left);return}
        const end=new Date()
        end.setHours(v.hour,v.minute+45,0,0)
        setTimeout(()=>ui.showTimePickerDialog({selected:end,useMilitaryTime:true,onAccept:(z:TimePickerResult)=>{
          this.change([this.value.trim(),left+'-'+pad(z.hour)+':'+pad(z.minute)].filter(Boolean).join('\n'))
        }}),280)
      }})
      return
    }
    ui.showDatePickerDialog({selected:selected,showTime:this.picker!=='date',useMilitaryTime:true,
      onDateAccept:(v:Date)=>{
        const left=this.stamp(v,this.picker!=='date')
        if(this.picker!=='windows') {this.change(left);return}
        setTimeout(()=>ui.showDatePickerDialog({selected:new Date(v.getTime()+3600000),showTime:true,
          useMilitaryTime:true,onDateAccept:(end:Date)=>{
            this.change([this.value.trim(),left+' ~ '+this.stamp(end,true)].filter(Boolean).join('\n'))
          }}),280)
      }})
  }
  build() {
    Column({space:6}) {
      Row({space:4}) {
        Text(this.label).fontSize(13).fontColor(SUB).fontWeight(FontWeight.Medium).layoutWeight(1)
        if(this.picker) {
          Button({type:ButtonType.Normal}) {
            Glyph({icon:this.picker==='clock' || this.picker==='periods'?$r('app.media.ic_clock'):$r('app.media.ic_calendar'),
              tint:INK,px:18})
          }.height(32).width(44).borderRadius(10).backgroundColor(TINT)
            .responseRegion({x:-2,y:-12,width:48,height:48})
            .accessibilityText('选择'+this.label).onClick(()=>this.pick())
        }
      }.width('100%')
      if (this.multiline) {
        TextArea({text:this.value,placeholder:this.hint}).fontSize(16).fontColor(TEXT).backgroundColor(SOFT)
          .borderRadius(13).padding(13).height(116).onChange((s:string)=>this.change(s))
          .accessibilityText(this.label)
      } else {
        TextInput({text:this.value,placeholder:this.hint}).constraintSize({minHeight:48}).fontSize(16).fontColor(TEXT)
        .type(this.secret?InputType.Password:this.numeric?InputType.Number:InputType.Normal)
        .cancelButton({style:CancelButtonStyle.INPUT})
        .backgroundColor(SOFT).borderRadius(13).padding({left:13,right:13}).onChange((s:string)=>this.change(s))
        .accessibilityText(this.label)
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}

export const GUTTER:number=20
export const SECTION_GAP:number=16

@ComponentV2
export struct RootHeading {
  @Require @Param text:string
  @Require @Param subtitle:string
  @Param showDate:boolean=false
  @Param inset:number=GUTTER
  @Param shrink:number=0
  @Param trailing:string=''
  @Event pick:()=>void=()=>{}
  @Event reset:()=>void=()=>{}
  @BuilderParam tools:()=>void
  build() {
    Column({space:2}) {
      Row() {
        Text(this.text).fontSize(34-this.shrink).fontWeight(FontWeight.Bold).fontColor(TEXT)
          .minFontSize(20).maxFontSize(34-this.shrink).maxFontScale(1.45).maxLines(1).layoutWeight(1)
        this.tools()
      }.width('100%').constraintSize({minHeight:48})
      Row({space:5}) {
        Row({space:5}) {
          Text(this.subtitle).fontSize(14).maxFontScale(1.45).fontColor(SUB).fontWeight(FontWeight.Medium)
            .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
          if(this.showDate) {Glyph({icon:$r('app.media.ic_down'),px:15,tint:SUB})}
        }.constraintSize({maxWidth:this.trailing?'71%':'100%'}).onClick(()=>{if(this.showDate)this.pick()})
        .responseRegion({x:0,y:-13,width:'100%',height:48})
        .accessibilityGroup(true).accessibilityText(this.subtitle+(this.showDate?'，选择日期':''))
        Blank()
        if(this.trailing) {
          Text(this.trailing).fontColor(INK).fontSize(14).onClick(()=>this.reset())
            .responseRegion({x:-5,y:-13,width:'120%',height:48})
        }
      }.width('100%').constraintSize({minHeight:21}).padding({right:8})
    }.alignItems(HorizontalAlign.Start).width('100%')
    .padding({left:this.inset,right:Math.max(0,this.inset-10),top:12,bottom:16})
  }
}
