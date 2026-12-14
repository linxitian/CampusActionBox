import { Chat } from './Chat'
import { recall, remember } from '../domain/Dialogue'
import { Model, action, uuid } from '../app/Model'
import { State, copy, preferences } from '../domain/State'
import { AvailabilityRule,Ambiguity,ChatTurn,CalendarHint,Preferences,PreferenceResult, Semester } from '../domain/Contracts'
import { compactRules,ruleFields,applyWindow,applyPrefs,descriptionOf,WindowFields,RuleGroup,
  saveTerm,semester,periodText } from '../domain/Settings'
import { DAYS } from '../domain/Views'
import { numberField } from '../domain/Editor'
import {
  FILL, BG, CARD, INK, TEXT, SUB, TINT, DANGER, IconButton, MainButton, EntryField, SectionTitle,
  MenuLine, PageBar
} from './Kit'

@ComponentV2
export struct TermPage {
  @Require @Param vm:Model
  @Local sid:string=''
  @Local label:string=''
  @Local date:string=''
  @Local count:string=''
  @Local periods:string=''
  @Local error:string=''
  @Local base:number=-1

  aboutToAppear():void {
    const terms=this.vm.schedule.semesters
    const partial=this.vm.schedule.pendingCalendars
    this.setTerm(partial?.length===1?partial[0]:terms.find(t=>t.id===this.vm.data.options.termId) ?? terms[0])
    this.base=this.vm.schedule.revision
  }
  setTerm(t?:Semester|CalendarHint):void {
    this.sid=t?.id ?? uuid()
    this.label=t?.name ?? '本学期'
    this.date=t?.week1Monday ?? ''
    this.count=t?.weekCount?String(t.weekCount):''
    this.periods=periodText(t)
    this.error=''
  }
  async save():Promise<void> {
    try {
      const term=semester(this.sid,this.label,this.date,this.count,this.periods,this.vm.zone)
      const a=action(this.vm.data,'SEMESTER','已更新学期与节次',term.id,'COURSE_CHANGED')
      a.base=this.base
      if (await this.vm.commit(a,(state:State)=>saveTerm(state,term))) this.vm.back()
      else this.error=this.vm.toast||'没有修改'
    } catch (e) {this.error=(e as Error).message}
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:'学期与节次',actionText:this.vm.schedule.semesters.length?'新学期':'',action:()=>this.setTerm()})
      Scroll() {
        Column({space:16}) {
          if (this.vm.schedule.semesters.length) {
            Select(this.vm.schedule.semesters.map((t:Semester):SelectOption=>{return {value:t.name}}))
              .value(this.vm.schedule.semesters.find(t=>t.id===this.sid)?.name || '添加学期')
              .onSelect((index:number)=>this.setTerm(this.vm.schedule.semesters[index])).width('100%')
          }
          Column({space:14}) {
            EntryField({label:'学期名称',value:this.label,hint:'例如 秋季学期',change:(v:string)=>{this.label=v}})
            EntryField({label:'第一教学周的周一',value:this.date,hint:'年-月-日',change:(v:string)=>{this.date=v}})
            EntryField({label:'教学周总数',value:this.count,hint:'1 至 53',numeric:true,change:(v:string)=>{this.count=v}})
          }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
          Column({space:10}) {
            if(this.vm.schedule.items.some(i=>i.pendingCourses?.length)) {
              Text('保存后会为能够对应到这个学期的课次补全时间。').fontSize(14).fontColor(INK).width('100%')
            }
            Text('每日节次').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%')
            Text('依次输入学校的实际时间，每行代表一节。课程的起止节次会引用这里的时间。')
              .fontSize(14).fontColor(SUB).lineHeight(21).width('100%')
            TextArea({text:this.periods,placeholder:'例如\n08:00-08:45\n08:55-09:40'})
              .fontSize(16).height(185).backgroundColor(BG).fontColor(TEXT).padding(14).borderRadius(14)
              .onChange((v:string)=>{this.periods=v})
          }.padding(16).borderRadius(18).backgroundColor(CARD)
        }.width('100%').padding({left:20,right:20,bottom:20})
      }.width('100%').layoutWeight(1).scrollBar(BarState.Off).align(Alignment.Top)
      if (this.error) { Text(this.error).fontSize(14).fontColor(DANGER).width('90%') }
      MainButton({label:'保存学期',press:()=>this.save()}).padding({left:20,right:20,top:8,bottom:12})
    }.width('100%').height('100%').backgroundColor(BG)
  }
}

@ComponentV2
export struct PreferencePage {
  @Require @Param vm:Model
  @Param focus:string=''
  @Local pref:Preferences=preferences('Asia/Shanghai')
  @Local disabledRules:AvailabilityRule[]=[]
  @Local selected:WindowFields=ruleFields()
  @Local showEdit:boolean=false
  @Local error:string=''
  @Local ruleError:string=''
  @Local text:string=''
  @Local result:PreferenceResult|undefined=undefined
  @Local parsing:boolean=false
  @Local turns:ChatTurn[]=[]
  @Local showTurns:boolean=false
  @Local daily:string=''
  @Local pause:string=''
  @Local buffer:string=''
  @Local min:string=''
  @Local ideal:string=''
  @Local max:string=''
  @Local base:number=-1
  @Local advanced:boolean=false

  aboutToAppear():void {
    this.fill(copy(this.vm.schedule.preferences))
    this.turns=recall(this.vm.data,'preferences')
    this.disabledRules=copy(this.vm.data.options.disabledRules ?? [])
    this.base=this.vm.schedule.revision
    this.advanced=this.focus==='study'
  }

  fill(p:Preferences):void {
    this.pref=p
    this.daily=String(p.maxDailyTaskMinutes)
    this.pause=String(p.breakMinutes)
    this.buffer=String(p.bufferMinutes ?? 0)
    this.min=String(p.minSessionMinutes)
    this.ideal=String(p.preferredSessionMinutes)
    this.max=String(p.maxSessionMinutes ?? 120)
  }

  preferred():Preferences {
    const p=copy(this.pref)
    p.maxDailyTaskMinutes=numberField(this.daily,1,1440,'每日上限')
    p.breakMinutes=numberField(this.pause,0,1440,'休息分钟')
    p.bufferMinutes=numberField(this.buffer,0,180,'准备和移动分钟')
    p.minSessionMinutes=numberField(this.min,1,1440,'最短时长')
    p.preferredSessionMinutes=numberField(this.ideal,p.minSessionMinutes,1440,'理想时长')
    p.maxSessionMinutes=numberField(this.max,p.preferredSessionMinutes,1440,'最长时长')
    return p
  }

  async parse():Promise<void> {
    if(this.parsing || !this.text.trim())return
    this.parsing=true
    this.error=''
    try {
      const r=await this.vm.client.parse(this.text,this.result?.proposed ?? this.preferred(),uuid(),this.turns)
      this.result=r
      this.turns=r.conversation ?? []
      this.showTurns=true
      this.text=''
    }
    catch(e){this.error=(e as Error).message}
    finally {this.parsing=false}
  }

  async save():Promise<void> {
    try {
      if(this.result) throw Error('请先采用或取消 AI 建议')
      const prefs=this.preferred()
      const a=action(this.vm.data,'PREFERENCES','已更新作息和规划偏好','','PREFERENCE_CHANGED')
      a.base=this.base
      if (await this.vm.commit(a,(state:State)=>{
        applyPrefs(state,prefs)
        state.options.disabledRules=copy(this.disabledRules)
        remember(state,'preferences',this.turns)
      })) this.vm.back()
      else this.error=this.vm.toast || '没有需要保存的修改'
    } catch (e) {this.error=(e as Error).message}
  }

  show(group?:RuleGroup):void {
    this.selected=ruleFields(group)
    this.ruleError=''
    this.showEdit=true
  }
  update(mutate:(f:WindowFields)=>void):void {
    const f=copy(this.selected)
    mutate(f)
    this.selected=f
    this.ruleError=''
  }
  remove(group:RuleGroup,disable:boolean):void {
    const p=copy(this.pref)
    if (disable) this.disabledRules=this.disabledRules.concat(p.rules.filter((r:AvailabilityRule,j:number)=>group.positions.includes(j)))
    p.rules=p.rules.filter((r:AvailabilityRule,j:number)=>!group.positions.includes(j))
    this.pref=p
  }

  @Builder
  ruleEditor() {
    Column({space:10}) {
      Row() {
        Text('作息时段').fontSize(22).fontWeight(FontWeight.Bold).fontColor(TEXT).layoutWeight(1)
        IconButton({icon:$r('app.media.ic_close'),label:'关闭',press:()=>{this.showEdit=false}})
      }.width('100%')
      Scroll() {
        Column({space:14}) {
          Row({space:6}) {
            ForEach(['可安排','不安排','优先安排'],(v:string,j:number)=>{
              Button(v).fontSize(14).layoutWeight(1).height(42)
              .fontColor(this.selected.kind===['AVAILABLE','PROTECTED','PREFERRED'][j]?Color.White:INK)
              .backgroundColor(this.selected.kind===['AVAILABLE','PROTECTED','PREFERRED'][j]?FILL:TINT)
              .onClick(()=>this.update((r:WindowFields)=>{r.kind=['AVAILABLE','PROTECTED','PREFERRED'][j]}))
            })
          }.width('100%')
          EntryField({label:'名称',value:this.selected.label,hint:'例如 早餐、午休、晚自习、睡眠',
            change:(v:string)=>this.update((f:WindowFields)=>{f.label=v})})
          Row({space:10}) {
            EntryField({label:'开始时间',value:this.selected.from,hint:'08:00',
              change:(v:string)=>this.update((f:WindowFields)=>{f.from=v})}).layoutWeight(1)
            EntryField({label:'结束时间',value:this.selected.to,hint:'21:00',
              change:(v:string)=>this.update((f:WindowFields)=>{f.to=v})}).layoutWeight(1)
          }.width('100%')
          Text('结束早于开始时，按跨午夜处理。').width('100%').fontSize(13).fontColor(SUB)
          Row({space:4}) {
            ForEach(DAYS,(d:string,i:number)=>{
              Button(d).fontSize(14).fontColor(this.selected.days.includes(i+1)?Color.White:INK).padding(0)
                .height(40).layoutWeight(1).backgroundColor(this.selected.days.includes(i+1)?FILL:TINT)
                .onClick(()=>this.update((f:WindowFields)=>{
                  f.date=''
                  if(f.days.includes(i+1))f.days=f.days.filter(n=>n!==i+1)
                  else f.days.push(i+1)
                }))
            })
          }.width('100%')
          EntryField({label:'仅指定日期（填写后取代星期）',value:this.selected.date,hint:'年-月-日',
            change:(v:string)=>this.update((f:WindowFields)=>{f.date=v})})
          if(this.ruleError){Text(this.ruleError).fontColor(DANGER).fontSize(14).width('100%')}
          MainButton({label:'更新时段',press:()=>{
            try {
              this.pref=applyWindow(this.pref,this.selected)
              this.showEdit=false
            }catch(e){this.ruleError=(e as Error).message}
          }})
        }.width('100%').padding({bottom:18})
      }.layoutWeight(1).align(Alignment.Top)
    }.width('100%').height('100%').padding({left:20,right:20,bottom:12})
  }

  @Builder
  windows() {
    SectionTitle({title:'日常作息',small:true,trailing:'添加时段',press:()=>this.show()})
    Text('学习只安排在可用时间内，禁止时段优先于可用时间。偏好时段只影响排序。')
      .fontSize(14).lineHeight(21).fontColor(SUB).width('100%')
    Column() {
      ForEach(compactRules(this.pref.rules),(g:RuleGroup)=>{
        Row({space:6}) {
          Column({space:4}) {
            Text(g.label).fontSize(16).fontWeight(FontWeight.Medium).fontColor(TEXT)
            Text(g.summary).fontSize(13).fontColor(SUB)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start).onClick(()=>this.show(g))
          IconButton({icon:$r('app.media.ic_edit'),label:'修改',px:17,tint:INK,press:()=>this.show(g)})
          IconButton({icon:$r('app.media.ic_trash'),label:'删除',px:17,tint:SUB,press:()=>this.remove(g,false)})
          Toggle({type:ToggleType.Switch,isOn:true}).onChange((v:boolean)=>{if(!v)this.remove(g,true)})
        }.width('100%').padding({left:16,right:10,top:9,bottom:9})
      },(g:RuleGroup)=>JSON.stringify(g))
      ForEach(compactRules(this.disabledRules),(g:RuleGroup)=>{
        Row() {
          Text(g.label+'  '+g.summary).fontSize(14).fontColor(SUB).layoutWeight(1)
          Toggle({type:ToggleType.Switch,isOn:false}).onChange((v:boolean)=>{
            if(v) {
              const p=copy(this.pref)
              p.rules=p.rules.concat(this.disabledRules.filter((r:AvailabilityRule,j:number)=>g.positions.includes(j)))
              this.disabledRules=this.disabledRules.filter((r:AvailabilityRule,j:number)=>!g.positions.includes(j))
              this.pref=p
            }
          })
        }.width('100%').padding(16)
      },(g:RuleGroup)=>'off'+JSON.stringify(g))
      MenuLine({title:'添加作息时段',icon:$r('app.media.ic_plus'),press:()=>this.show()})
    }.width('100%').backgroundColor(CARD).borderRadius(18)
  }

  @Builder
  sessions() {
    SectionTitle({title:'学习与规划',small:true})
    Column({space:14}) {
      EntryField({label:'每日任务上限（分钟）',value:this.daily,numeric:true,change:(s:string)=>{this.daily=s}})
      Row({space:10}) {
        EntryField({label:'休息间隔',value:this.pause,numeric:true,change:(s:string)=>{this.pause=s}}).layoutWeight(1)
        EntryField({label:'准备及移动时间',value:this.buffer,numeric:true,change:(s:string)=>{this.buffer=s}}).layoutWeight(1)
      }.width('100%')
      Row({space:8}) {
        EntryField({label:'最短分钟',value:this.min,numeric:true,change:(s:string)=>{this.min=s}}).layoutWeight(1)
        EntryField({label:'理想分钟',value:this.ideal,numeric:true,change:(s:string)=>{this.ideal=s}}).layoutWeight(1)
        EntryField({label:'最长分钟',value:this.max,numeric:true,change:(s:string)=>{this.max=s}}).layoutWeight(1)
      }.width('100%')
      Row() {
        Text('允许拆分新任务').fontColor(TEXT).fontSize(16).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.pref.defaultSplittable!==false}).onChange((v:boolean)=>{
          const p=copy(this.pref);p.defaultSplittable=v;this.pref=p
        })
      }
      Row() {
        Text('优先保留原有时间').fontColor(TEXT).fontSize(16).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.pref.preserveExistingPlans}).onChange((v:boolean)=>{
          const p=copy(this.pref);p.preserveExistingPlans=v;this.pref=p
        })
      }
    }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
  }
  @Builder
  language() {
    Column({space:12}) {
      Row() {
        Text('和 AI 商量作息').fontColor(TEXT).fontSize(17).fontWeight(FontWeight.Medium).layoutWeight(1)
        if (this.turns.length) {
          Button(this.showTurns?'收起对话':'对话 · '+this.turns.length).fontSize(13).height(36)
            .fontColor(INK).backgroundColor(TINT).onClick(()=>{this.showTurns=!this.showTurns})
        }
      }.width('100%')
      if (this.showTurns && this.turns.length) {
        Chat({turns:this.turns,compact:true,waiting:this.parsing?this.text:'',
          repeat:(s:string)=>{if(!this.parsing)this.text=s},
          clear:()=>this.vm.confirm('清空偏好对话？','已生效的偏好保持不变。','清空',()=>{
            this.vm.local((s:State)=>remember(s,'preferences',[])).then(()=>{
              this.turns=[];this.showTurns=false
            }).catch((err:Error)=>this.vm.failure(err))
          })}).width('100%').height(206)
      }
      EntryField({label:this.result?'继续调整这份建议':'描述习惯和偏好',hint:'例如 周日上午休息，每天最多学习四小时',value:this.text,
        change:(s:string)=>{this.text=s}}).enabled(!this.parsing)
      MainButton({label:this.parsing?'解析中':this.result?'继续调整':'预览偏好建议',secondary:true,loading:this.parsing,
        active:!!this.text.trim(),press:()=>this.parse()})
      if (this.result) {
        Text(descriptionOf(this.result.proposed)).fontSize(14).fontColor(TEXT).width('100%')
        ForEach(compactRules(this.result.proposed.rules),(g:RuleGroup)=>{
          Text(g.label+'  '+g.summary).fontSize(14).fontColor(SUB).width('100%')
        })
        ForEach(this.result.ambiguities,(q:Ambiguity)=>{Text(q.message).fontSize(14).fontColor(DANGER)})
        Row({space:8}) {
          MainButton({label:'取消',active:!this.parsing,secondary:true,press:()=>{this.result=undefined;this.turns=recall(this.vm.data,'preferences')}}).layoutWeight(1)
          MainButton({label:'采用建议',active:!this.parsing && !this.result.ambiguities.some(a=>a.blocking),press:()=>{
            if (this.result) this.fill(this.result.proposed)
            this.result=undefined
            this.text=''
          }}).layoutWeight(1)
        }
      }
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:this.advanced?'学习与规划':'日常作息'})
      Scroll() {
        Column({space:16}) {
          if (this.advanced) {this.sessions()}
          this.language()
          if (!this.advanced) {this.windows();this.sessions()}
          else {this.windows()}
        }.width('100%').padding({left:20,right:20,bottom:28})
      }.align(Alignment.Top).scrollBar(BarState.Off).width('100%').layoutWeight(1)
      if (this.error) {Text(this.error).fontSize(14).fontColor(DANGER).width('90%')}
      MainButton({label:'保存长期偏好',active:!this.parsing,press:()=>this.save()}).padding({left:20,right:20,top:8,bottom:12})
    }.width('100%').height('100%').backgroundColor(BG)
    .bindSheet($$this.showEdit,this.ruleEditor(),{height:'87%',dragBar:true,showClose:false,backgroundColor:CARD})
  }
}
