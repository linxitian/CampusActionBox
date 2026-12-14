import { dependencyText, planningReason } from '../domain/PlanView'
import { remaining } from '../domain/Availability'
import { ImportFlow } from '../app/ImportFlow'
import { courseHint, timeHint, weekHint } from '../domain/Pending'
import { restoreCancelled } from '../domain/Lifecycle'
import { periodLabel, teachingWeeks } from '../domain/Time'
import { Model, Route, action } from '../app/Model'
import { Block, Step, CourseRule, Item, CourseException, PendingCourse } from '../domain/Contracts'
import { State } from '../domain/State'
import { live, ms, occupied, calendar, DAY } from '../domain/Time'
import { title, duration, parts, progress, dateTime, timeLabel, DAYS, locationOf } from '../domain/Views'
import { requireRule } from '../domain/Rules'
import { BG, CARD, TEXT, SUB, INK, LINE, BLUE, DANGER, TINT, PageBar, Glyph, MenuLine, MainButton, CircleAction, IconButton, Empty } from './Kit'

@ComponentV2
export struct Detail {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Require @Param flow:ImportFlow

  @Computed
  get item():Item|undefined {return this.vm.item(this.route.id)}
  @Computed
  get steps():Step[] {return parts(this.vm.schedule,this.route.id)}
  @Computed
  get rules():CourseRule[] {return this.vm.schedule.courseRules.filter(r=>r.itemId===this.route.id)}
  @Computed
  get events():Block[] {
    if(!this.item) return []
    if (this.item.kind==='COURSE') {
      const blocks=calendar(this.vm.schedule,this.vm.now-14*DAY,this.vm.now+365*DAY).filter(b=>b.itemId===this.route.id)
      const selected=blocks.find(b=>b.id===this.route.slot)
      return (selected?[selected]:[]).concat(blocks.filter(b=>b.id!==this.route.slot && ms(b.endAt)>this.vm.now).slice(0,6))
    }
    return this.vm.schedule.blocks.filter(b=>b.itemId===this.route.id && (occupied(b)||b.status==='COMPLETED'))
      .sort((a:Block,b:Block)=>ms(a.startAt)-ms(b.startAt))
  }
  @Computed
  get exceptions():CourseException[] {
    return this.vm.schedule.courseExceptions.filter(e=>this.rules.some(r=>r.id===e.ruleId))
  }
  @Computed
  get original():string {
    const source=this.vm.data.sources.find(v=>v.id===this.vm.data.sourceIds[this.route.id])
    return source?.text || (source?.images.length ? source.images.length+' 张原图' : '')
  }

  @Computed
  get current():Item {return this.item!}

  @Computed
  get reasoning():string {return this.item?planningReason(this.vm.data,this.item,this.vm.now):''}

  dependency(x:Step):string {return dependencyText(this.vm.schedule,x.id)}

  toggleLock(b:Block):void {
    const lock=b.mobility!=='LOCKED'
    const a=action(this.vm.data,'LOCK',lock?'已锁定这个时段':'已解除锁定',b.id)
    this.vm.commit(a,(s:State)=>{
      const block=s.schedule.blocks.find(x=>x.id===b.id)
      requireRule(block && block.revision===b.revision && block.mobility!=='IMMUTABLE','时段已变化')
      block.mobility=lock?'LOCKED':'MOVABLE'
      block.status='ACTIVE'
    })
  }
  quick(b:Block):void {
    this.vm.quickSlot=b.id
    this.vm.quickStart=ms(b.startAt)
    this.vm.quickEnd=ms(b.endAt)
    this.vm.showQuick=true
  }

  @Builder
  hero() {
    Stack({alignContent:Alignment.BottomEnd}) {
      Image($r('app.media.campus')).width('35%').height(88).objectFit(ImageFit.Contain).opacity($r('app.float.campus_alpha'))
        .margin({bottom:8}).hitTestBehavior(HitTestMode.None).accessibilityLevel('no')
        .geometryTransition(this.vm.motion(1) && this.vm.day.upcoming?.itemId===this.current.id?'feature-'+this.current.id:'')
      Column({space:9}) {
        Row({space:9}) {
          Glyph({icon:this.current.kind==='COURSE'?$r('app.media.ic_cap'):this.steps.length?$r('app.media.ic_layers'):$r('app.media.ic_note'),tint:INK})
          Text(this.current.title).fontSize(24).minFontSize(19).maxFontSize(24).fontWeight(FontWeight.Bold).fontColor(TEXT).layoutWeight(1)
        }.width('100%')
        if (this.current.location) { Text(this.current.location).fontSize(15).fontColor(SUB) }
        if (this.current.relatedCourseId) { Text(this.vm.item(this.current.relatedCourseId)?.title ?? '').fontSize(14).fontColor(INK) }
      }.width('100%').constraintSize({minHeight:104}).justifyContent(FlexAlign.Center)
        .padding({left:17,right:'35%',top:23,bottom:23}).alignItems(HorizontalAlign.Start)
    }.width('100%').linearGradient({angle:80,colors:[[$r('app.color.ice'),0],[$r('app.color.sky'),1]]})
      .borderRadius(22).clip(true)
    if (this.current.description) {
      Text(this.current.description).fontSize(16).lineHeight(24).fontColor(TEXT).padding(16).width('100%')
        .backgroundColor(CARD).borderRadius(18).copyOption(CopyOptions.LocalDevice)
    }
    if(this.current.deadlineAt || this.current.estimatedMinutes) {
      Row({space:8}) {
        if (this.current.deadlineAt) {
          Column({space:6}) {
            Text('截止时间').fontSize(13).fontColor(SUB)
            Text(dateTime(ms(this.current.deadlineAt),this.vm.zone)).fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        }
        if (this.current.estimatedMinutes) {
          Column({space:6}) {
            Text('预计用时').fontSize(13).fontColor(SUB)
            Text(duration(this.current.estimatedMinutes)).fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        }
      }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
    }
    if(this.current.kind==='PROJECT' || this.current.kind==='FLEXIBLE') {
      Row({space:8}) {
        Column({space:6}) {
          Text('剩余用时').fontSize(13).fontColor(SUB)
          Text(this.current.estimatedMinutes!==null || this.current.remainingMinutes!==null?duration(remaining(this.current)):'待补充')
            .fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold)
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        Column({space:6}) {
          Text('重要程度').fontSize(13).fontColor(SUB)
          Text(String(this.current.prioritySource==='USER'?this.current.priority:this.current.importance ?? this.current.priority)+' / 100')
            .fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Bold)
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
    }
  }

  @Builder
  stepSection() {
    Column({space:8}) {
      Row() {
        Text('步骤与依赖').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT)
        Blank()
        if(live(this.current.status)) {
          Button('添加步骤').height(36).fontSize(14).backgroundColor(TINT).fontColor(INK)
            .responseRegion({x:0,y:-6,width:'100%',height:48}).onClick(()=>this.vm.go('edit',this.current.id,'addStep'))
        }
      }.width('100%')
      if (this.steps.length) {
        Row({space:8}) {
          Progress({value:progress(this.vm.schedule,this.current.id),total:100,type:ProgressType.Linear})
            .color(BLUE).backgroundColor(LINE).layoutWeight(1).style({strokeWidth:8})
          Text(progress(this.vm.schedule,this.current.id)+'%').fontWeight(FontWeight.Medium).fontColor(TEXT).fontSize(15)
        }
        ForEach(this.steps,(x:Step,j:number)=>{
          Row({space:8}) {
            Text(String(j+1)).fontColor(INK).fontSize(14).width(26).height(26).backgroundColor(TINT)
              .borderRadius(13).textAlign(TextAlign.Center)
            Column({space:4}) {
              Text(x.title).fontSize(16).fontColor(TEXT).fontWeight(FontWeight.Medium)
              Text('预计 '+duration(x.estimatedMinutes)+(this.dependency(x)?' · '+this.dependency(x):''))
                .fontSize(12).fontColor(SUB)
            }.alignItems(HorizontalAlign.Start).layoutWeight(1).constraintSize({minHeight:48}).onClick(()=>{
              if(live(this.current.status) && live(x.status))this.vm.go('edit',this.current.id,x.id)
              else if (x.status==='COMPLETED')this.vm.go('history','steps')
            })
            if (live(this.current.status) || x.status==='COMPLETED') {
              CircleAction({vm:this.vm,item:this.current,stepId:x.id,done:x.status==='COMPLETED'})
            }
          }.width('100%')
        },(x:Step)=>x.id+'-'+x.revision+'-'+this.dependency(x))
      }
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }

  @Builder
  courseSection() {
    ForEach(this.rules,(rule:CourseRule)=>{
      Column() {
        if (rule.teacher) { MenuLine({title:'任课教师',detail:rule.teacher,icon:$r('app.media.ic_person'),press:()=>this.vm.go('edit',this.route.id,rule.id)}) }
        MenuLine({title:'星期'+DAYS[rule.weekday-1]+'  第 '+periodLabel(rule.startPeriod,rule.endPeriod)+' 节',
          icon:$r('app.media.ic_clock'),detail:(rule.location?rule.location+' · ':'')+teachingWeeks(rule.weeks),
          press:()=>this.vm.go('edit',this.route.id,rule.id)})
      }.width('100%').borderRadius(18).backgroundColor(CARD)
    },(r:CourseRule)=>r.id+'-'+r.revision)
    if (this.exceptions.length) {
      Column({space:8}) {
        Text('课表变动').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT)
        ForEach(this.exceptions,(e:CourseException)=>{
          Text(e.originalLocalDate+'  '+(e.startAt?'调至 '+dateTime(ms(e.startAt),this.vm.zone):'已停课')).fontSize(14).fontColor(SUB)
        },(e:CourseException)=>e.id+'-'+e.revision)
      }.alignItems(HorizontalAlign.Start).width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
    }
  }

  @Builder
  scheduleSection() {
    Column() {
      MenuLine({title:'计划安排',icon:$r('app.media.ic_calendar'),badge:this.events.length+' 个时段',press:()=>this.vm.go('plan',this.current.id)})
      ForEach(this.events,(b:Block)=>{
        Row({space:6}) {
          Column({space:5}) {
            Text(dateTime(ms(b.startAt),this.vm.zone)+timeLabel(b,this.vm.zone).slice(5))
              .fontSize(15).fontColor(b.status==='BLOCKED'?DANGER:TEXT).fontWeight(FontWeight.Medium)
            Text(b.status==='BLOCKED'?'锁定时段与日程或前置步骤冲突，请调整':
              b.stepId?title(this.vm.schedule,b):locationOf(this.vm.schedule,b)||'在课表中定位').fontSize(13).fontColor(SUB)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start).constraintSize({minHeight:48}).onClick(()=>this.vm.locate(b,this.current.id))
          if (b.mobility!=='IMMUTABLE' && occupied(b)) {
            IconButton({icon:b.mobility==='LOCKED'?$r('app.media.ic_lock'):$r('app.media.ic_unlock'),
              label:b.mobility==='LOCKED'?'解除锁定':'锁定',tint:INK,px:18,press:()=>this.toggleLock(b)})
          }
          if (occupied(b)) {
            IconButton({icon:$r('app.media.ic_edit'),label:'调整时段',px:18,press:()=>this.quick(b)})
          }
        }.padding({left:16,right:4,top:8,bottom:8}).width('100%')
      },(b:Block)=>b.id+'-'+b.revision)
      if (!this.events.length) {
        Text(this.item && live(this.item.status)?'还没有可执行的时段':'没有后续安排').fontSize(14).fontColor(SUB)
          .padding(16).width('100%')
      }
    }.backgroundColor(CARD).borderRadius(18).width('100%')
  }

  @Builder
  body() {
    Scroll() {
      Column({space:14}) {
        this.hero()
        if (this.vm.data.missed[this.current.id]>=2 && live(this.current.status)) {
          Column({space:10}) {
            Text('已多次错过时段').fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%')
            Text('进度尚未确认，自动补排已暂停。可以编辑剩余用时，或按现有用时继续。')
              .fontSize(14).fontColor(SUB).width('100%')
            MainButton({label:'按剩余时长继续安排',secondary:true,press:()=>{
              const a=action(this.vm.data,'ACK_PROGRESS','已恢复自动安排',this.current.id)
              a.affected=[this.current.id]
              this.vm.commit(a,()=>{},false).then((ok:boolean)=>{
                if (ok)this.vm.notify(a.description)
              })
            }})
          }.padding(16).width('100%').borderRadius(18).backgroundColor(CARD)
        }
        if (this.current.pendingTime || this.current.pendingCourses?.length) {
          Column({space:6}) {
            if (this.current.pendingTime) {
              MenuLine({title:'信息待定',detail:timeHint(this.current.pendingTime),icon:$r('app.media.ic_clock'),
                press:()=>this.vm.go('edit',this.current.id)})
            }
            ForEach(this.current.pendingCourses ?? [],(r:PendingCourse)=>{
              MenuLine({title:courseHint(r),detail:[weekHint(r),r.teacher,r.location].filter(v=>!!v).join(' · '),
                icon:$r('app.media.ic_cap'),press:()=>this.vm.go('edit',this.current.id,r.id)})
            },(r:PendingCourse)=>JSON.stringify(r))
            if(live(this.current.status)) {
              Button('告诉 AI 如何调整').height(48).fontColor(INK).fontSize(15).backgroundColor(TINT)
                .onClick(()=>this.flow.supplement(this.current.id))
            }
          }.width('100%').backgroundColor(CARD).padding({bottom:12}).borderRadius(18)
        }
        if (this.rules.length) { this.courseSection() }
        if (this.current.kind==='FLEXIBLE' || this.current.kind==='PROJECT') {
          if(!this.current.pendingTime && live(this.current.status)) {
            MenuLine({title:'与 AI 调整任务',detail:'修改步骤、用时、前置关系或执行时段',
              icon:$r('app.media.ic_layers'),press:()=>this.flow.supplement(this.current.id)})
              .backgroundColor(TINT).borderRadius(18)
          }
          this.stepSection()
          if(this.reasoning) {
            Column({space:6}) {
              Text('安排依据').fontSize(16).fontWeight(FontWeight.Medium).fontColor(TEXT).width('100%')
              Text(this.reasoning).fontSize(14).fontColor(SUB).width('100%')
            }.width('100%').padding(16).borderRadius(18).backgroundColor(CARD)
          }
        }
        if(!this.current.pendingTime && (this.current.kind!=='COURSE' || this.rules.length)) { this.scheduleSection() }
        Column() {
          if (live(this.current.status)) {
            MenuLine({title:'提醒设置',icon:$r('app.media.ic_bell'),detail:this.current.reminderMinutes===-1?'不提醒':
              this.current.reminderMinutes!=null?'提前 '+this.current.reminderMinutes+' 分钟':'使用个人偏好',press:()=>this.vm.go('edit',this.current.id)})
          }
          if (this.original) {
            MenuLine({title:'原始信息',icon:$r('app.media.ic_layers'),detail:this.original,press:()=>this.vm.go('source',this.current.id)})
          }
          if (live(this.current.status)) {
            MenuLine({title:'取消安排',icon:$r('app.media.ic_close'),destructive:true,press:()=>this.vm.remove(this.current.id,false)})
          }
          MenuLine({title:'删除整项',icon:$r('app.media.ic_trash'),destructive:true,press:()=>this.vm.remove(this.current.id,true)})
        }.backgroundColor(CARD).borderRadius(18)
      }.width('100%').padding({left:20,right:20,bottom:24})
    }.layoutWeight(1).scrollBar(BarState.Off).align(Alignment.Top)
    if(this.current.kind!=='COURSE' && live(this.current.status)) {
      MainButton({label:'标记为完成',press:()=>this.vm.complete(this.current.id)})
        .padding({left:20,right:20,top:8,bottom:12})
    } else if(this.current.status==='CANCELLED') {
      MainButton({label:'恢复已取消的安排',press:()=>{
        const a=action(this.vm.data,'RESTORE_CANCELLED','已恢复安排',this.current.id,'TASK_REOPENED')
        a.affected=[this.current.id]
        this.vm.commit(a,(s:State)=>restoreCancelled(s,this.current.id))
      }}).padding(16)
    } else if(this.current.status==='COMPLETED' || this.current.status==='ARCHIVED') {
      MainButton({label:'恢复到待办',press:()=>this.vm.restore(this.current.id)}).padding(16)
    } else if (this.rules.length && this.events.length) {
      MainButton({label:'在课表中定位',press:()=>this.vm.locate(this.events[0],this.current.id)}).padding(16)
    }
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:this.rules.length?'课程详情':this.steps.length?'目标详情':'事项详情',
        actionText:this.item && live(this.item.status)?'编辑':'',action:()=>this.vm.go('edit',this.route.id)})
      if (this.item && !this.vm.data.deleted[this.route.id]) {
        this.body()
      } else {
        Empty({title:'内容已移除',info:'返回查看最新安排。'})
      }
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
