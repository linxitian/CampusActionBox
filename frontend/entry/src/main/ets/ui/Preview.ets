import { Chat } from './Chat'
import { planSummary } from '../domain/Dialogue'
import { stepTimes } from '../domain/SavedDrafts'
import { Model } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import {
  Item, Step, Draft, DraftOperation, CourseRule, Ambiguity, Unscheduled, DeleteDraftObject,
  UpsertCourseException, PendingCourse, Period, CalendarHint, Semester
} from '../domain/Contracts'
import { onlyUntimed, changeSlot, draftSteps, draftRules, draftBlocks, drop, targetId, cardContent, DiffRow } from '../domain/Draft'
import { guidanceFor, isTimePoint, needsInfo, courseHint, weekHint, timeHint, previewTerms, previewCalendar } from '../domain/Pending'
import { ms, hm, periodLabel, teachingWeeks } from '../domain/Time'
import { dateTime, timeLabel, localInput, parseTime, duration, DAYS, reasonText, windowLabel } from '../domain/Views'
import {
  BG, CARD, TEXT, SUB, INK, TINT, DANGER, Glyph, IconButton, PageBar, MainButton, SectionTitle,
  MenuLine, Empty, EntryField
} from './Kit'

@ComponentV2
export struct Preview {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local talking:boolean=false
  @Local allItems:boolean=false
  @Local allSlots:boolean=false
  @Local selected:string=''
  @Local from:string=''
  @Local to:string=''
  @Local expanded:string=''

  aboutToDisappear():void {
    if(!this.flow.busy)this.flow.save().catch((err:Error)=>this.vm.failure(err))
  }

  // Navigation may render one more frame after the saved draft has been cleared.
  @Computed
  get viewDraft():Draft {
    if (this.flow.draft) return this.flow.draft
    return {id:'',baseRevision:0,draftRevision:1,operations:[],dependencies:[],dependencyReplaceItemIds:[],
      ambiguities:[],plan:null,summary:''}
  }

  @Computed
  get stepSchedule():Map<string,string> {return stepTimes(this.flow.rows,this.vm.zone,this.flow.record.retainedSteps)}

  label(i:Item):string {
    const d=this.viewDraft
    const b=draftBlocks(d,i.id)[0]
    const values:string[]=[]
    if (b)values.push(dateTime(ms(b.startAt),this.vm.zone)+' – '+timeLabel(b,this.vm.zone).slice(-5))
    if (i.pendingTime)values.push(timeHint(i.pendingTime))
    if (i.deadlineAt)values.push(dateTime(ms(i.deadlineAt),this.vm.zone)+' 截止')
    if (i.estimatedMinutes)values.push('预计 '+duration(i.estimatedMinutes))
    if (i.location && i.kind!=='COURSE')values.push(i.location)
    if (i.reminderMinutes!=null) values.push(i.reminderMinutes<0?'不提醒':i.reminderMinutes===0?'准时提醒':'提前 '+duration(i.reminderMinutes)+' 提醒')
    if (i.prioritySource==='USER')values.push('重要程度 '+i.priority)
    if (i.relatedCourseId) {
      const related=this.flow.items.find(v=>v.id===i.relatedCourseId) ?? this.vm.item(i.relatedCourseId)
      if(related)values.push('关联 '+related.title)
    }
    if (i.earliestStartAt)values.push('最早 '+dateTime(ms(i.earliestStartAt),this.vm.zone))
    if (i.executionWindows?.length) values.push(i.executionWindows.map(w=>windowLabel(w,this.vm.zone)).join('、'))
    return values.join('  ·  ')
  }
  courseLabel(r:CourseRule):string {
    const term=previewTerms(this.vm.schedule,this.viewDraft).find(t=>t.id===r.semesterId)
    const a=term?.periods.find(p=>p.periodNo===r.startPeriod)
    const b=term?.periods.find(p=>p.periodNo===r.endPeriod)
    return '星期'+DAYS[r.weekday-1]+' · 第 '+periodLabel(r.startPeriod,r.endPeriod)+' 节'+
      (a && b?'  '+hm(a.startMinute)+'–'+hm(b.endMinute):'')
  }
  summary():string {
    const n=this.flow.items.length,slots=this.flow.rows.length
    if (this.flow.needsReview) return '这是暂存时的预览，日程已有变化'
    if (this.flow.changed) return '已更新预览，请核对后确认'
    if(this.flow.blocked)return '还有需要确认的变更'
    if(this.flow.record.manualPlan)return '已核对 '+n+' 项任务的规划'
    if(this.flow.record.supplement)return n===1?'调整「'+this.flow.items[0].title+'」':'补充 '+n+' 项日程信息'
    if(this.flow.items.some(needsInfo))return '识别到 '+n+' 项，可以先导入'
    if(n && this.flow.items.every(isTimePoint))return n===1?'已按指定时间安排':'已按指定时间安排 '+n+' 项'
    if (!this.viewDraft.operations.length) return this.viewDraft.plan?'整体规划预览':'未发现可导入的事项'
    if (n===1 && slots===1 && this.flow.items[0].kind==='FIXED' && draftBlocks(this.viewDraft,this.flow.items[0].id).length)
      return '已按指定时间安排'
    return (n?'识别到 '+n+' 项':'请核对日程变更')+(slots?'，建议 '+slots+' 个时段':'')
  }
  @Computed
  get guidance():string {
    const d=this.viewDraft
    if (this.flow.needsReview) return '点「更新预览」核对最新日程。确认后才会保存到日程。'
    if (d.ambiguities.some(q=>!!q.courseChange))return '可以直接告诉 AI 原课次、调课日期和起止时间。'
    if (this.flow.record.repeatedSource || d.ambiguities.some(q=>q.field==='duplicate'))return '已有相似内容，确认后将单独保存。'
    const item=this.flow.items.find(needsInfo)
    if(item) {
      const guide=guidanceFor(this.vm.schedule,item,d)
      return guide.effect+' 可以说“'+guide.example+'”。'
    }
    if (this.flow.record.manualPlan)return planSummary(d.plan)
    if (!d.operations.length && !d.plan) return '可在下方补充一句待办，例如“加一项，明天交表”。'
    if (this.flow.blocked)return '在下方补充时间、地点或其他信息，AI 会更新这份预览。'
    if (this.flow.items.length && this.flow.items.every(isTimePoint))return '课表只标出时间点，不占用时长。'
    return ''
  }
  @Computed
  get suggestion():string {
    if(this.guidance)return this.guidance
    if(this.flow.items.some(i=>draftSteps(this.viewDraft,i.id).length))
      return '可以说“把第二步拆成两步”“再给最后一步加十分钟”，也可以追问安排原因。'
    return '可以补充时间、地点、提醒，或说“帮我拆成三步，再找时间安排”。'
  }
  predecessors(d:Draft,id:string,x:Step):string {
    const parts=draftSteps(d,id)
    const before=d.dependencies.filter(e=>e.successorId===x.id)
      .map(e=>parts.findIndex(p=>p.id===e.predecessorId)+1).filter(k=>k>0)
    return [x.status==='COMPLETED'?'已完成':before.length?'先完成第 '+before.join('、')+' 步':'',
      x.deadlineAt?dateTime(ms(x.deadlineAt),this.vm.zone)+' 截止':''].filter(v=>!!v).join(' · ')
  }
  @Computed
  get academic():CalendarHint|Semester|undefined {return previewCalendar(this.vm.data,this.viewDraft)}
  edited(id:string):boolean {return this.flow.highlights.includes(id)}
  editor(i:Item,child:string=''):void {this.vm.go('editDraft',i.id,child)}
  editTime(r:DiffRow):void {
    this.selected=r.id
    this.from=localInput(ms(r.startAt),this.vm.zone)
    this.to=localInput(ms(r.endAt),this.vm.zone)
  }
  async saveTime():Promise<void> {
    if (await this.flow.modify((d:Draft)=>changeSlot(this.vm.data,d,this.selected,
      parseTime(this.from,this.vm.zone),parseTime(this.to,this.vm.zone),Date.now()),false)) this.selected=''
  }

  @Builder
  issue(q:Ambiguity) {
    Column({space:5}) {
      Text(q.message).fontSize(14).fontColor(q.blocking?DANGER:SUB).width('100%')
      if (q.courseChange) {
        Row({space:10}) {
          Button('核对课次').height(48).fontColor(INK).backgroundColor(TINT).onClick(()=>{
            const index=this.viewDraft.ambiguities.findIndex(a=>JSON.stringify(a)===JSON.stringify(q))
            if (index>=0)this.vm.go('courseChange','',String(index))
          })
          Button('跳过这项').height(48).fontColor(SUB).backgroundColor(CARD).onClick(()=>this.flow.modify((d:Draft)=>{
            const index=d.ambiguities.findIndex(a=>JSON.stringify(a)===JSON.stringify(q))
            if(index>=0)d.ambiguities.splice(index,1)
          }))
        }
      } else if ((q.field==='duplicate' || q.field==='review') && q.blocking) {
        Button(q.field==='duplicate'?'仍要单独添加':'已核对').fontColor(INK).backgroundColor(TINT).height(48)
          .onClick(()=>this.flow.modify((d:Draft)=>{
            d.ambiguities=d.ambiguities.filter(a=>a.targetId!==q.targetId || a.field!==q.field || a.message!==q.message)
          }))
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  card(i:Item,d:Draft) {
    Column({space:8}) {
      Row({space:6}) {
        Glyph({icon:i.kind==='COURSE'?$r('app.media.ic_cap'):i.kind==='FIXED'?$r('app.media.ic_calendar'):$r('app.media.ic_note'),
          tint:INK,px:21})
        Text(i.title).fontSize(17).minFontSize(15).maxFontSize(17).maxLines(2).fontWeight(FontWeight.Bold).fontColor(TEXT).layoutWeight(1).constraintSize({minHeight:48}).onClick(()=>this.editor(i))
        if (this.vm.item(i.id) && !this.flow.record.manualPlan) {Text('更新').fontSize(12).fontColor(INK)}
        IconButton({icon:$r('app.media.ic_edit'),tint:INK,label:'编辑'+i.title,px:18,press:()=>this.editor(i)})
        IconButton({icon:$r('app.media.ic_close'),label:'移除'+i.title,tint:SUB,px:19,
          press:()=>this.flow.modify((draft:Draft)=>drop(draft,i.id,this.vm.schedule.steps))})
      }.width('100%')
      if (this.label(i)) {
        Text(this.label(i)).fontSize(14).fontColor(SUB).lineHeight(22).width('100%').constraintSize({minHeight:48}).onClick(()=>this.editor(i))
      }
      if (i.description) {Text(i.description).fontSize(14).fontColor(SUB).width('100%').maxLines(3).textOverflow({overflow:TextOverflow.Ellipsis})}
      ForEach(draftRules(d,i.id),(r:CourseRule)=>{
        Column({space:6}) {
          Text(this.courseLabel(r)).fontSize(14).fontColor(TEXT).width('100%')
          Text(teachingWeeks(r.weeks)).fontSize(14).fontColor(INK).width('100%')
          if (r.teacher || r.location) {
            Text([r.teacher,r.location].filter(v=>!!v).join(' · ')).fontSize(14).fontColor(SUB).width('100%')
          }
        }.width('100%').constraintSize({minHeight:48}).onClick(()=>this.editor(i,r.id))
      },(r:CourseRule)=>r.id+'-'+r.weekday+'-'+r.startPeriod+'-'+r.endPeriod+'-'+r.weeks.join(','))
      ForEach(i.pendingCourses ?? [],(r:PendingCourse)=>{
        Column({space:5}) {
          Text(courseHint(r)).fontSize(14).fontColor(TEXT).width('100%')
          Text(weekHint(r)).fontSize(14).fontColor(INK).width('100%')
          if (r.teacher || r.location) {
            Text([r.teacher,r.location].filter(v=>!!v).join(' · ')).fontSize(14).fontColor(SUB).width('100%')
          }
        }.width('100%').constraintSize({minHeight:48}).onClick(()=>this.editor(i,r.id))
      },(r:PendingCourse)=>JSON.stringify(r))
      if (i.kind==='FLEXIBLE' || i.kind==='PROJECT') {
        Row({space:8}) {
          if(i.pendingTime || !draftSteps(d,i.id).length) {
            Button(i.pendingTime?'自动规划步骤':'AI 拆解与规划').fontSize(13).fontColor(INK).backgroundColor(TINT).height(48)
              .onClick(()=>this.flow.planItem(i.id))
          }
          if (draftSteps(d,i.id).length) {
            Text('共 '+draftSteps(d,i.id).length+' 步').fontColor(INK).fontSize(14).constraintSize({minHeight:48,minWidth:48})
              .onClick(()=>{this.expanded=this.expanded===i.id?'':i.id})
          }
          Blank()
          Button('添加步骤').fontSize(13).fontColor(INK).backgroundColor(TINT).height(48)
            .onClick(()=>this.editor(i,'addStep'))
        }.width('100%')
        if (draftSteps(d,i.id).length) {
          ForEach(draftSteps(d,i.id).slice(0,this.expanded===i.id?100:3),(x:Step,j:number)=>{
            Row({space:9}) {
              Text(String(j+1)).fontSize(13).fontColor(INK)
              Column({space:3}) {
                Text(x.title).fontSize(14).fontColor(TEXT).width('100%')
                if(this.predecessors(d,i.id,x)) {
                  Text(this.predecessors(d,i.id,x)).fontColor(SUB).fontSize(12).width('100%')
                }
                if(this.stepSchedule.has(x.id)) {
                  Text(this.stepSchedule.get(x.id) ?? '').fontColor(INK).fontSize(12).width('100%')
                }
              }.layoutWeight(1)
              Text(duration(x.estimatedMinutes)).fontSize(13).fontColor(SUB)
              if(x.status!=='COMPLETED') {Glyph({icon:$r('app.media.ic_next'),px:14,tint:SUB})}
            }.width('100%').constraintSize({minHeight:48}).onClick(()=>{if(x.status!=='COMPLETED')this.editor(i,x.id)})
          },(x:Step)=>x.id+'-'+x.estimatedMinutes+'-'+x.title+'-'+(this.stepSchedule.get(x.id) ?? ''))
          if (draftSteps(d,i.id).length>3) {
            Text(this.expanded===i.id?'收起':'展开全部步骤').fontColor(INK).fontSize(14).constraintSize({minHeight:48})
              .onClick(()=>{this.expanded=this.expanded===i.id?'':i.id})
          }
        }
      }
      ForEach(d.ambiguities.filter(a=>a.targetId===i.id),(q:Ambiguity)=>{this.issue(q)})
    }.padding({left:16,right:12,top:8,bottom:15}).width('100%').borderRadius(18)
    .backgroundColor(this.edited(i.id)?$r('app.color.ice'):CARD).animation({duration:this.vm.motion(240)})
  }

  exceptional(o:DraftOperation):string {
    if (o.op==='DELETE_OBJECT' && (o as DeleteDraftObject).targetType==='STEP')
      return '移除步骤「'+(this.vm.schedule.steps.find(x=>x.id===(o as DeleteDraftObject).targetId)?.title || '原步骤')+'」'
    if (o.op==='DELETE_OBJECT') return '取消「'+(this.vm.item((o as DeleteDraftObject).targetId)?.title || '原安排')+'」'
    const e=(o as UpsertCourseException).value
    const rule=this.vm.schedule.courseRules.find(r=>r.id===e.ruleId)
    return (this.vm.item(rule?.itemId||'')?.title ?? '')+'  '+e.originalLocalDate+
      (e.action==='CANCEL'?' 停课':' 调至 '+dateTime(ms(e.startAt!),this.vm.zone)+' – '+
        localInput(ms(e.endAt!),this.vm.zone).slice(-5)+(e.location?' · '+e.location:''))
  }

  rowKey(i:Item):string {
    return i.id+'-'+cardContent(this.viewDraft,i.id,this.vm.schedule.blocks)+'-'+
      draftSteps(this.viewDraft,i.id).map(x=>this.stepSchedule.get(x.id) ?? '').join('|')
  }

  @Builder
  contents() {
    Column({space:14}) {
      Row({space:12}) {
        Image($r('app.media.spark')).width(32).height(32)
        Column({space:5}) {
          Text(this.summary()).fontSize(16).fontWeight(FontWeight.Medium).fontColor(TEXT).width('100%')
          if(this.guidance) {
            Text(this.guidance).fontSize(13).lineHeight(20).fontColor(SUB).width('100%')
          }
        }.layoutWeight(1)
      }.width('100%').padding(15).backgroundColor(TINT).borderRadius(18)
      if (this.flow.items.some(i=>i.kind==='COURSE' && (!!this.viewDraft.calendar || !!i.pendingCourses?.length))) {
        Column({space:7}) {
          Row() {
            Text('学期与节次').fontColor(TEXT).fontWeight(FontWeight.Bold).fontSize(16).layoutWeight(1)
            Button('编辑').height(48).fontColor(INK).fontSize(15).backgroundColor(TINT)
              .onClick(()=>this.vm.go('editCalendar'))
          }.width('100%')
          Text((this.academic?.week1Monday?'第一周周一 '+this.academic?.week1Monday:'开学日期待补')+
            (this.academic?.weekCount?' · '+(this.viewDraft.inferredWeekCount?'按课表暂取 ':'共 ')+this.academic?.weekCount+' 周':''))
            .fontSize(14).fontColor(INK).width('100%')
          if (this.academic?.periods.length) {
            Flex({wrap:FlexWrap.Wrap}) {
              ForEach(this.academic?.periods ?? [],(p:Period)=>{
                Text('第'+p.periodNo+'节 '+hm(p.startMinute)+'–'+hm(p.endMinute)).fontSize(13).fontColor(SUB)
                  .margin({right:16,bottom:6})
              },(p:Period)=>p.periodNo+'-'+p.startMinute+'-'+p.endMinute)
            }.width('100%')
          }
          Text(this.viewDraft.calendar?'确认后，同学期已补齐的课次也会加入课表':this.academic?'当前学期信息，可补充缺少的节次':'可以先导入，稍后补充').fontSize(12).fontColor(SUB).width('100%')
        }.padding(16).width('100%').backgroundColor(CARD).borderRadius(18)
      }
      if (!this.viewDraft.operations.length && !this.viewDraft.plan && !this.flow.blocked &&
        !this.flow.record.supplement && !this.flow.record.manualPlan &&
        (this.flow.record.text.trim() || this.flow.record.images.length)) {
        MainButton({label:this.flow.record.images.length?'保留原图，直接导入日程':'按原文导入为日程',
          secondary:true,press:()=>this.flow.simple()})
      }
      if ((this.viewDraft.plan?.horizonDays ?? 7)>7) {
        Text('七天内空档不足，已将本次规划扩展至未来 30 天。').fontSize(14).fontColor(INK).width('100%')
      }
      if (this.viewDraft.planDeferred && !this.viewDraft.plan) {
        Text('暂时无法排出可用方案。仍可保存日程，之后会继续尝试规划。')
          .fontSize(14).fontColor(INK).width('100%')
      }
      if (this.viewDraft.temporaryPreferences) {
        Text('已按本次要求放宽临时规划条件（仅限所涉单日），每周长期作息保持不变。').fontSize(14).fontColor(INK).width('100%')
      }
      ForEach(this.viewDraft.notices ?? [],(v:string)=>{Text(v).fontSize(13).fontColor(SUB).width('100%')})
      ForEach(this.viewDraft.ambiguities.filter(q=>!this.flow.items.some(i=>i.id===q.targetId)),(q:Ambiguity)=>{this.issue(q)},
        (q:Ambiguity)=>JSON.stringify(q))
      if (this.viewDraft.plan && this.flow.record.manualPlan) {
        Text(this.viewDraft.plan?.explanation ?? '').fontSize(14).lineHeight(21).fontColor(SUB).width('100%')
      }
      ForEach(this.flow.items.slice(0,this.allItems || !this.flow.record.manualPlan?this.flow.items.length:3),
        (i:Item)=>{this.card(i,this.viewDraft)},(i:Item)=>this.rowKey(i))
      if (this.flow.record.manualPlan && this.flow.items.length>3) {
        Button(this.allItems?'收起任务':'查看全部 '+this.flow.items.length+' 项任务').fontSize(14).height(48)
          .backgroundColor(TINT).fontColor(INK).onClick(()=>{this.allItems=!this.allItems})
      }
      ForEach(this.viewDraft.operations.filter(o=>o.op==='DELETE_OBJECT'||o.op==='UPSERT_COURSE_EXCEPTION'),(o:DraftOperation)=>{
        Row() {
          MenuLine({title:this.exceptional(o),icon:$r('app.media.ic_refresh'),
            detail:o.op==='DELETE_OBJECT'?'确认后取消此项':'仅限这一次，点此核对课次',
            showArrow:o.op!=='DELETE_OBJECT',press:()=>{
              if(o.op==='UPSERT_COURSE_EXCEPTION')this.vm.go('courseChange',targetId(o))
            }}).layoutWeight(1)
          IconButton({icon:$r('app.media.ic_close'),label:'忽略本次变更',tint:SUB,px:18,
            press:()=>this.flow.modify((draft:Draft)=>drop(draft,targetId(o)))})
        }.width('100%').backgroundColor(CARD).borderRadius(16)
      },(o:DraftOperation)=>JSON.stringify(o))
      if (this.flow.rows.length) {
        SectionTitle({title:this.flow.record.manualPlan?'规划建议':'时间安排',small:true})
        if (this.flow.rows.some(r=>!this.flow.items.some(i=>i.id===r.itemId)) && !this.flow.record.manualPlan) {
          Text('下方包含本次安排对已有日程的影响。').fontSize(13).fontColor(SUB).width('100%')
        }
        Column({space:4}) {
          ForEach(this.flow.rows.slice(0,this.allSlots?this.flow.rows.length:4),(r:DiffRow)=>{
            Column({space:4}) {
              Row({space:10}) {
                Column({space:4}) {
                  Text((!this.flow.record.manualPlan && !this.flow.items.some(i=>i.id===r.itemId)?'已有日程 · ':'')+r.label).fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Medium)
                  if (r.prior) {Text('原定 '+dateTime(ms(r.prior),this.vm.zone)).fontSize(13).fontColor(SUB)}
                  Text(r.startAt?dateTime(ms(r.startAt),this.vm.zone)+' – '+localInput(ms(r.endAt),this.vm.zone).slice(-5):'移除此时段')
                  .fontSize(14).fontColor(INK)
                }.alignItems(HorizontalAlign.Start).layoutWeight(1)
                if (r.mutable) {
                  IconButton({icon:$r('app.media.ic_edit'),label:'调整建议时段',tint:INK,px:17,press:()=>this.editTime(r)})
                }
              }.width('100%')
              if (this.selected===r.id) {
                EntryField({picker:'stamp',label:'开始',value:this.from,change:(v:string)=>{this.from=v}})
                EntryField({picker:'stamp',label:'结束',value:this.to,change:(v:string)=>{this.to=v}})
                MainButton({label:'保存时间',secondary:true,press:()=>this.saveTime()})
              }
            }.padding({top:10,bottom:10}).width('100%')
          },(r:DiffRow)=>r.id+'-'+r.startAt+'-'+r.endAt+'-'+r.label)
          if (this.flow.rows.length>4) {
            Button(this.allSlots?'收起时段':'查看全部 '+this.flow.rows.length+' 个时段')
              .height(48).fontSize(15).fontColor(INK).backgroundColor(Color.Transparent)
              .onClick(()=>{this.allSlots=!this.allSlots})
          }
        }.padding({left:16,right:10,top:6,bottom:6}).width('100%').backgroundColor(CARD).borderRadius(18)
      }
      if (this.viewDraft.plan) {
        ForEach(this.viewDraft.plan?.unscheduled ?? [],(v:Unscheduled)=>{
          Text((!this.flow.record.manualPlan && !this.flow.items.some(i=>i.id===v.itemId)?'已有日程 · ':'')+
            (draftSteps(this.viewDraft,v.itemId).find(x=>x.id===v.stepId)?.title ??
            this.flow.items.find(i=>i.id===v.itemId)?.title ?? this.vm.item(v.itemId)?.title ?? '')+'  ·  '+
            duration(v.remainingMinutes)+' 待排，'+reasonText(v.reason)).fontSize(14).fontColor(SUB).width('100%')
        })
        if (!this.viewDraft.operations.length && !this.viewDraft.plan?.operations.length) {
          Text('目前的安排已符合约束，无需调整。').fontColor(SUB).fontSize(15)
        }
      }
    }.padding({left:20,right:20,bottom:20}).width('100%')
  }

  @Builder
  switcher() {
    Row({space:4}) {
      Button('日程预览').height(40).fontSize(14).fontWeight(FontWeight.Medium).layoutWeight(1)
        .responseRegion({x:0,y:-4,width:'100%',height:48})
        .fontColor(this.talking?SUB:INK).backgroundColor(this.talking?Color.Transparent:CARD)
        .borderRadius(12).onClick(()=>{this.talking=false})
      Button('与 AI 对话'+(this.viewDraft.conversation?.length?' · '+this.viewDraft.conversation.length:''))
        .height(40).fontSize(14).fontWeight(FontWeight.Medium).layoutWeight(1)
        .responseRegion({x:0,y:-4,width:'100%',height:48})
        .fontColor(this.talking?INK:SUB).backgroundColor(this.talking?CARD:Color.Transparent)
        .borderRadius(12).onClick(()=>{this.talking=true})
    }.backgroundColor(TINT).borderRadius(15).padding(4).margin({left:20,right:20,bottom:12})
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:this.flow.record.manualPlan?'规划预览':this.flow.record.supplement?'调整日程':'导入预览',actionText:'暂存',enabledAction:!this.flow.busy,
        action:()=>this.flow.stash()})
      this.switcher()
      if(this.talking) {
        Chat({turns:this.viewDraft.conversation ?? [],suggestion:this.suggestion,
          waiting:this.flow.busy?this.flow.instruction:'',
          clear:()=>this.vm.confirm('清空这段对话？','保留日程预览，清除历史消息和上一次调整的撤销记录。','清空',()=>this.flow.forgetConversation()),
          repeat:(v:string)=>this.flow.editInstruction(v)})
          .layoutWeight(1).width('100%').padding({left:20,right:20})
      } else {
        Scroll() {
          if (this.flow.draft) {this.contents()}
          else {Empty({title:'暂未生成预览'})}
        }.layoutWeight(1).width('100%').align(Alignment.Top).enabled(!this.flow.busy).scrollBar(BarState.Off)
      }
      Column({space:8}) {
        if (this.flow.draft) {
          Row({space:4}) {
            if (this.flow.record.previous) {
              IconButton({icon:$r('app.media.ic_undo'),label:'撤销上次修改',tint:INK,px:20,
                press:()=>this.flow.previous()})
            }
            TextArea({text:this.flow.instruction,placeholder:this.talking?'继续对话…':'告诉 AI 如何调整或补充…'}).maxLength(2000)
              .fontSize(15).backgroundColor(CARD).constraintSize({minHeight:48,maxHeight:96})
              .maxLines(3).padding({left:14,right:12,top:13,bottom:12}).borderRadius(16).layoutWeight(1).fontColor(TEXT)
              .onChange((v:string)=>this.flow.editInstruction(v)).onSubmit(()=>this.flow.adjust(()=>{this.talking=true}))
              .enterKeyType(EnterKeyType.Send).accessibilityText('告诉 AI 如何调整')
            IconButton({icon:$r('app.media.ic_send'),label:'调整预览',px:20,
              tint:this.flow.instruction.trim()?INK:SUB,base:TINT,press:()=>this.flow.adjust(()=>{this.talking=true})})
              .enabled(!!this.flow.instruction.trim())
          }.width('100%').enabled(!this.flow.busy)
        }
        if (this.flow.blocked && !this.flow.record.supplement &&
          (this.flow.record.images.length || this.flow.record.text.trim())) {
          Button(this.flow.record.images.length?'保留原图直接导入':'按原文直接导入').height(48)
            .fontSize(14).fontColor(INK).backgroundColor(TINT).onClick(()=>this.flow.simple())
        }
        if (this.flow.error || this.flow.blocked) {
          Text(this.flow.error || '可直接补充信息，或点开标记的变更进行核对。').fontSize(14).fontColor(DANGER).width('100%')
        }
        Row({space:8}) {
          Button('取消').width(80).height(50).borderRadius(16).fontColor(INK).backgroundColor(TINT)
            .enabled(!this.flow.busy).onClick(()=>this.flow.discard())
          MainButton({label:this.flow.busyLabel || (this.talking?'查看更新的预览':this.flow.needsReview?'更新预览':this.flow.record.supplement?'保存调整':this.flow.record.manualPlan?'应用规划':this.flow.record.repeatedSource?'另存一份':'确认导入'),
            loading:!!this.flow.busy,active:this.talking || !this.flow.blocked && (this.flow.needsReview || onlyUntimed(this.viewDraft) || !!this.viewDraft.planDeferred || !!this.flow.draft?.plan) &&
              (!!this.flow.draft?.operations.length || !!this.flow.draft?.plan?.operations.length),
            press:()=>{if(this.talking)this.talking=false;else this.flow.confirm()}}).layoutWeight(1)
        }.width('100%')
      }.width('100%').padding({left:20,right:20,top:8,bottom:12})
    }.height('100%').width('100%').backgroundColor(BG)
  }
}
