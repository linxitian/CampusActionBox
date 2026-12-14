import { Model, Route, action, uuid } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { State } from '../domain/State'
import { Draft, Step, Item, Semester, CourseException } from '../domain/Contracts'
import { previewTerms } from '../domain/Pending'
import { draftSteps, draftItems } from '../domain/Draft'
import { Fields, blankFields, editData, setField, saveFields, deletePart } from '../domain/Editor'
import { BG, CARD, SUB, TEXT, INK, BLUE, DANGER, TINT, PageBar, EntryField, MainButton, MenuLine } from './Kit'

@ComponentV2
export struct Editor {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Param flow:ImportFlow|undefined=undefined
  @Local f:Fields=blankFields()
  @Local extra:boolean=false
  @Local error:string=''
  @Local pending:boolean=false
  @Local resetOverrides:string[]=[]
  @Local base:number=-1
  @Local draftVersion:number=-1
  @Computed
  get steps():Step[] {
    const d=this.flow?.draft
    return (d?draftSteps(d,this.f.id):this.vm.schedule.steps.filter(x=>x.itemId===this.f.id))
      .filter(x=>x.id!==this.f.stepId && x.status!=='CANCELLED')
  }
  @Computed
  get courses():Item[] {
    const upcoming=this.flow?.draft?draftItems(this.flow.draft).filter(i=>i.kind==='COURSE'):[]
    return upcoming.concat(this.vm.schedule.items.filter(i=>i.kind==='COURSE' && i.status==='PENDING' && !upcoming.some(x=>x.id===i.id)))
  }
  @Computed
  get terms():Semester[] {return previewTerms(this.vm.schedule,this.flow?.draft ?? undefined)}
  @Computed
  get term():Semester|undefined {return this.terms.find(t=>t.id===this.f.term)}

  aboutToAppear():void {
    try {
      this.f=editData(this.vm.data,this.route.id,this.route.slot,uuid(),this.flow?.draft ?? undefined)
      this.base=this.vm.schedule.revision
      this.draftVersion=this.flow?.record.version ?? -1
      this.extra=!!this.f.earliest || !!this.f.windows
    } catch(e){this.error=(e as Error).message}
  }

  set(name:string,value:string):void {
    this.f=setField(this.f,name,value)
    this.error=''
  }

  async apply(remove:boolean=false):Promise<void> {
    if (this.pending) return
    this.pending=true
    this.error=''
    try {
      const id=uuid()
      const now=Date.now()
      let saved=false
      if (this.flow) {
        if (this.draftVersion!==this.flow.record.version) throw Error('预览已发生变化，请返回重新编辑')
        saved=await this.flow.modify((d:Draft)=>{
          if (remove) deletePart(this.vm.data,this.f,now,d)
          else saveFields(this.vm.data,this.f,id,now,d)
        })
        if(!saved) this.error=this.flow.error
      } else {
        const type=this.f.kind==='COURSE'?'COURSE_CHANGED':this.f.kind==='FIXED'?'FIXED_CHANGED':'ITEM_CHANGED'
        const a=action(this.vm.data,'EDIT',remove?'已移除步骤':'已保存修改',this.f.id,type)
        a.base=this.base
        a.affected=[this.f.id]
        saved=await this.vm.commit(a,(state:State)=>{
          if (remove) deletePart(state,this.f,now)
          else {
            saveFields(state,this.f,id,now)
            state.schedule.courseExceptions=state.schedule.courseExceptions.filter(e=>!this.resetOverrides.includes(e.id))
          }
        })
        if (!saved) this.error=this.vm.toast || '内容没有变化'
      }
      if (saved) this.vm.back()
    } catch(e) {this.error=(e as Error).message}
    finally {this.pending=false}
  }

  @Builder
  input(label:string,key:string,value:string,hint:string='',numeric:boolean=false) {
    EntryField({label:label,value:value,hint:hint,numeric:numeric,picker:['deadline','earliest','start','end'].includes(key)?'stamp':'',change:(v:string)=>this.set(key,v)})
  }
  @Builder
  courseFields() {
    Column({space:13}) {
      if (this.terms.length) {
        Text('学期').fontColor(SUB).fontSize(13).width('100%')
        Select(this.terms.map((s:Semester):SelectOption=>{return {value:s.name}}))
          .accessibilityText('所属学期，'+(this.term?.name ?? '未选择'))
          .width('100%').height(48).value(this.term?.name ?? '选择学期')
          .onSelect((i:number)=>this.set('term',this.terms[i].id))
      } else {
        if(this.flow) {
          Text('可先保存已知信息，回到预览后告诉 AI 学期起点、周次或节次时间。')
            .fontColor(SUB).fontSize(14).lineHeight(21).width('100%')
        } else {
          MenuLine({title:'补充学期与节次',detail:'也可先保存已知信息',icon:$r('app.media.ic_cap'),
            press:()=>this.vm.go('settings','term')})
        }
      }
      this.input('任课教师','teacher',this.f.teacher,'选填')
      Row({space:8}) {
        EntryField({label:'星期（1–7）',value:this.f.weekday,numeric:true,change:(s:string)=>this.set('weekday',s)}).layoutWeight(1)
        EntryField({label:'开始节次',value:this.f.first,numeric:true,change:(s:string)=>this.set('first',s)}).layoutWeight(1)
        EntryField({label:'结束节次',value:this.f.last,numeric:true,change:(s:string)=>this.set('last',s)}).layoutWeight(1)
      }.width('100%')
      this.input('教学周','weeks',this.f.weeks,'例如 1-8,10,12')
      Row({space:8}) {
        ForEach(['每周','单周','双周'],(v:string,j:number)=>{
          Button(v).fontColor(INK).fontSize(14).height(48).layoutWeight(1).backgroundColor(TINT).onClick(()=>{
            if (!this.term) {this.error='请先选择学期';return}
            const weeks:number[]=[]
            for(let n=1;n<=this.term.weekCount;n++) {
              if (!j || n%2===j%2) weeks.push(n)
            }
            this.set('weeks',weeks.join(','))
          })
        })
      }.width('100%')
    }.padding(16).width('100%').backgroundColor(CARD).borderRadius(18)
  }
  @Builder
  workFields() {
    Column({space:14}) {
      this.input('截止时间（可选）','deadline',this.f.deadline,'年-月-日 时:分')
      Row({space:10}) {
        EntryField({label:'预计分钟',value:this.f.duration,numeric:true,change:(s:string)=>this.set('duration',s)}).layoutWeight(1)
        if (!this.steps.length || this.f.stepId) {
          EntryField({label:'剩余分钟',value:this.f.remaining,numeric:true,change:(s:string)=>this.set('remaining',s)}).layoutWeight(1)
        }
      }.width('100%')
      if(!this.f.stepId) {
        this.input('重要程度（0–100）','priority',this.f.priority,'',true)
        if (this.courses.length) {
          Row() {
            Text('关联课程').fontColor(TEXT).fontSize(15)
            Select(this.courseOptions()).layoutWeight(1).margin({left:12})
              .accessibilityText('关联课程，'+(this.courses.find(i=>i.id===this.f.course)?.title || '未关联')).height(48).value(this.courses.find(i=>i.id===this.f.course)?.title || '未关联')
            .onSelect((i:number)=>this.set('course',this.courses[i-1]?.id ?? ''))
          }.width('100%')
        }
      }
      Row() {
        Text('允许分段完成').fontColor(TEXT).fontSize(15)
        Blank()
        Toggle({type:ToggleType.Switch,isOn:this.f.split}).width(36).height(20)
          .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('允许分段完成').selectedColor(BLUE).onChange((v:boolean)=>{
          const next=setField(this.f,'title',this.f.title)
          next.split=v
          this.f=next
        })
      }.width('100%').constraintSize({minHeight:48})
      if (this.f.stepId && this.steps.length) {
        Text('先完成以下步骤').fontColor(SUB).fontSize(14).width('100%')
        ForEach(this.steps,(step:Step)=>{
          Row() {
            Checkbox().width(24).height(24).responseRegion({x:-12,y:-12,width:48,height:48}).accessibilityText('先完成'+step.title).select(this.f.predecessors.includes(step.id)).onChange((selected:boolean)=>{
              const next=setField(this.f,'title',this.f.title)
              next.predecessors=this.f.predecessors.filter(id=>id!==step.id)
              if (selected) next.predecessors.push(step.id)
              this.f=next
            })
            Text(step.title).fontColor(TEXT).fontSize(15).layoutWeight(1).margin({left:12})
          }.width('100%').constraintSize({minHeight:48})
        },(s:Step)=>s.id)
      }
      Text(this.extra?'收起执行条件':'设置执行条件').fontSize(15).fontColor(INK).width('100%')
        .constraintSize({minHeight:48}).onClick(()=>{this.extra=!this.extra})
      if (this.extra) {
        this.input('最早可开始（可选）','earliest',this.f.earliest,'年-月-日 时:分')
        Row({space:8}) {
          EntryField({label:'最短分钟',value:this.f.min,numeric:true,change:(s:string)=>this.set('min',s)}).layoutWeight(1)
          EntryField({label:'理想分钟',value:this.f.preferred,numeric:true,change:(s:string)=>this.set('preferred',s)}).layoutWeight(1)
          EntryField({label:'最长分钟',value:this.f.max,numeric:true,change:(s:string)=>this.set('max',s)}).layoutWeight(1)
        }.width('100%')
        EntryField({picker:'windows',label:'可执行时间（每行一段，选填）',value:this.f.windows,multiline:true,
          hint:'年-月-日 时:分 ~ 年-月-日 时:分',change:(s:string)=>this.set('windows',s)})
      }
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }

  courseOptions():SelectOption[] {
    const arr:SelectOption[]=[{value:'未关联'}]
    for(const c of this.courses)arr.push({value:c.title})
    return arr
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:this.f.newStep?'添加步骤':this.f.stepId?'编辑步骤':this.flow?'编辑预览':'编辑事项'})
      Scroll() {
        Column({space:16}) {
          Column({space:14}) {
            this.input('名称','title',this.f.title,'请输入名称')
            if(!this.f.stepId) {this.input('地点','location',this.f.location,'选填')}
            if(this.f.kind==='FIXED') {
              this.input('开始时间','start',this.f.start,'年-月-日 时:分')
              this.input('结束时间','end',this.f.end,'选填，可只填 16:30')
            }
            EntryField({label:'要求与备注',value:this.f.description,hint:'选填',multiline:true,
              change:(v:string)=>this.set('description',v)})
          }.padding(16).width('100%').backgroundColor(CARD).borderRadius(18)
          if (this.f.kind==='COURSE') {
            this.courseFields()
            if(!this.flow && this.vm.schedule.courseExceptions.some(e=>e.ruleId===this.f.ruleId)) {
              Column({space:8}) {
                Text('调课与停课').fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold).width('100%')
                Text('保存时会移除不再属于此周期的变更。').fontSize(13).fontColor(SUB).width('100%')
                ForEach(this.vm.schedule.courseExceptions.filter(e=>e.ruleId===this.f.ruleId),(e:CourseException)=>{
                  Row({space:8}) {
                    Text(e.originalLocalDate+(e.action==='MOVE'?' 调课':' 停课')).fontSize(14).fontColor(TEXT).layoutWeight(1)
                    Button(this.resetOverrides.includes(e.id)?'保留变更':'恢复原课次').height(48).fontSize(14)
                      .fontColor(INK).backgroundColor(TINT).onClick(()=>{
                        this.resetOverrides=this.resetOverrides.includes(e.id)?this.resetOverrides.filter(id=>id!==e.id):
                          this.resetOverrides.concat([e.id])
                      })
                  }.width('100%')
                },(e:CourseException)=>e.id+'-'+e.revision)
              }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
            }
          } else if (this.f.kind!=='FIXED') {
            this.workFields()
          }
          if (!this.f.stepId) {
            EntryField({label:'提前提醒（分钟，留空跟随设置，-1 关闭）',value:this.f.lead,hint:'跟随设置',
              change:(v:string)=>this.set('lead',v)}).padding(16).borderRadius(18).backgroundColor(CARD)
          } else if (!this.f.newStep) {
            MainButton({label:'移除步骤',destructive:true,press:()=>this.vm.confirm('移除这一步？','相关的依赖也会更新。','移除',()=>this.apply(true))})
          }
        }.width('100%').padding({left:20,right:20,bottom:24}).enabled(!this.pending)
      }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      Column({space:8}) {
        if (this.error) {Text(this.error).fontSize(14).fontColor(DANGER).width('100%')}
        MainButton({label:this.flow?'更新预览':'保存修改',active:!this.f.stepId || !!this.f.title.trim(),loading:this.pending,press:()=>this.apply()})
      }.width('100%').padding({left:20,right:20,bottom:12,top:8})
    }.height('100%').width('100%').backgroundColor(BG)
  }
}
