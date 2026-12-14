import { Model, Route, uuid } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { Draft, CourseRule } from '../domain/Contracts'
import { copy } from '../domain/State'
import { periodLabel, teachingWeeks } from '../domain/Time'
import { ChangeForm, changeClass, changeForm, emptyChange, rulesOn } from '../domain/CourseDraft'
import { DAYS } from '../domain/Views'
import { BG, CARD, DANGER, TEXT, INK, GUTTER, MainButton, PageBar, EntryField } from './Kit'

@ComponentV2
export struct CourseChange {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Require @Param flow:ImportFlow
  @Local form:ChangeForm=emptyChange()
  @Local error:string=''
  private version:number=0
  private base:number=0

  aboutToAppear():void {
    try {
      this.base=this.vm.schedule.revision
      this.version=this.flow.record.version
      this.form=changeForm(this.vm.schedule,this.flow.draft!,this.route.id,this.route.slot?Number(this.route.slot):-1)
    } catch (e) {this.error=(e as Error).message}
  }
  @Computed
  get options():CourseRule[] {return rulesOn(this.vm.schedule,this.form.course,this.form.original)}
  describe(r:CourseRule):string {
    return '周'+DAYS[r.weekday-1]+' · 第 '+periodLabel(r.startPeriod,r.endPeriod)+' 节 · '+teachingWeeks(r.weeks)
  }
  current():string {
    const selected=this.options.find(r=>r.id===this.form.rule) ?? (this.options.length===1?this.options[0]:undefined)
    return selected?this.describe(selected):!this.options.length?'当天无此课程':'选择具体课次'
  }
  update(apply:(f:ChangeForm)=>void):void {
    const next=copy(this.form)
    apply(next)
    this.form=next
    this.error=''
  }
  async save():Promise<void> {
    if (this.base!==this.vm.schedule.revision || this.version!==this.flow.record.version) {
      this.error='日程或预览已变化，请返回重新核对'
      return
    }
    if(await this.flow.modify((d:Draft)=>changeClass(this.vm.schedule,d,this.form,uuid(),Date.now())))this.vm.back()
    else this.error=this.flow.error
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:'核对课次'})
      Scroll() {
        Column({space:16}) {
          Text(this.vm.item(this.form.course)?.title || '').fontSize(22).fontColor(TEXT).fontWeight(FontWeight.Bold).width('100%')
          Column({space:13}) {
            EntryField({picker:'date',label:'原上课日期',value:this.form.original,hint:'年-月-日',
              change:(s:string)=>this.update((v:ChangeForm)=>{v.original=s.trim()})})
            Select(this.options.map((r:CourseRule):SelectOption=>{return {value:this.describe(r)}}))
              .accessibilityText('调整课次，'+this.current())
              .value(this.current()).width('100%').height(48).enabled(!!this.options.length).accessibilityText('选择上课节次')
              .onSelect((i:number)=>this.update((v:ChangeForm)=>{v.rule=this.options[i].id}))
            Row({space:10}) {
              MainButton({label:'调整时间',secondary:this.form.action!=='MOVE',
                press:()=>this.update((v:ChangeForm)=>{v.action='MOVE'})}).layoutWeight(1)
              MainButton({label:'本次停课',secondary:this.form.action!=='CANCEL',
                press:()=>this.update((v:ChangeForm)=>{v.action='CANCEL'})}).layoutWeight(1)
            }.width('100%')
          }.padding(16).backgroundColor(CARD).borderRadius(18)
          if(this.form.action==='MOVE') {
            Column({space:14}) {
              EntryField({picker:'stamp',label:'调至',hint:'年-月-日 时:分',value:this.form.start,
                change:(s:string)=>this.update((v:ChangeForm)=>{v.start=s})})
              EntryField({picker:'stamp',label:'结束',hint:'年-月-日 时:分',value:this.form.end,
                change:(s:string)=>this.update((v:ChangeForm)=>{v.end=s})})
              EntryField({label:'上课地点',value:this.form.place,hint:'留空沿用原教室',
                change:(s:string)=>this.update((v:ChangeForm)=>{v.place=s})})
            }.padding(16).backgroundColor(CARD).borderRadius(18)
          }
          Text('仅调整这一次课，确认导入后生效。').fontColor(INK).fontSize(14).width('100%')
        }.width('100%').padding({left:GUTTER,right:GUTTER,bottom:22})
      }.layoutWeight(1).align(Alignment.Top).width('100%').scrollBar(BarState.Off)
      if(this.error){Text(this.error).fontColor(DANGER).fontSize(14).width('90%')}
      MainButton({label:'更新预览',active:!!this.form.course,loading:!!this.flow.busy,press:()=>this.save()})
        .padding({left:GUTTER,right:GUTTER,top:8,bottom:12})
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
