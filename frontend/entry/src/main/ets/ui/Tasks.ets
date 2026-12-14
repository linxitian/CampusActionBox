import { includeDeparting } from '../domain/Transitions'
import { Model } from '../app/Model'
import { Item, Step } from '../domain/Contracts'
import { live, ms } from '../domain/Time'
import { tasks, taskList, taskSection, TaskRow, parts, progress, duration, dateTime } from '../domain/Views'
import {
  FILL, RootHeading, GUTTER, BG, CARD, TEXT, SUB, LINE, BLUE, DANGER, Glyph, IconButton, CircleAction,
  Empty
} from './Kit'

@ComponentV2
export struct Tasks {
  @Require @Param vm: Model
  @Local expanded: string=''
  @Computed
  get courses():Item[] {
    return this.vm.schedule.items.filter(i=>i.kind==='COURSE' && live(i.status) && !this.vm.data.deleted[i.id])
  }
  @Computed
  get selectedCourse():Item|undefined {
    return this.courses.find(c=>c.id===this.vm.courseFilter)
  }
  @Computed
  get rows():TaskRow[] {
    const rows=taskList(this.vm.data,this.vm.now,this.vm.filter,this.vm.search,this.vm.courseFilter)
    if (this.vm.filter===2 || this.vm.filter===4) return rows
    return includeDeparting(rows,this.vm.leaving.flatMap(v=>v.tasks),(r:TaskRow)=>r.item.id)
  }
  @Computed
  get active():TaskRow[] {return tasks(this.vm.schedule,this.vm.now,0,'',this.selectedCourse?.id ?? '')}
  @Computed
  get completed():number {
    const cid=this.selectedCourse?.id ?? ''
    return this.vm.data.completions.filter(v=>!v.revokedAt && !v.stepId && (!cid || this.vm.item(v.itemId)?.relatedCourseId===cid)).length
  }

  courseMenu():MenuElement[] {
    const menu:MenuElement[]=[{value:'全部课程',action:()=>{this.vm.courseFilter=''}}]
    for (const c of this.courses) {
      const id=c.id
      menu.push({value:c.title,action:()=>{this.vm.courseFilter=id}})
    }
    return menu
  }

  count(n:number):number {
    if (n===0) return this.active.length
    if (n===1) return this.active.filter(r=>r.urgent).length
    if (n===2) return this.completed
    return this.rows.length
  }

  @Builder
  chip(name:string,n:number) {
    Button({type:ButtonType.Capsule}) {
      Row({space:4}) {
        Text(name).fontSize(14).fontWeight(FontWeight.Medium).fontColor(this.vm.filter===n?Color.White:TEXT)
        Text(String(this.count(n))).fontSize(13).fontColor(this.vm.filter===n?Color.White:SUB)
      }
    }.height(38).padding({left:13,right:13}).backgroundColor(this.vm.filter===n?FILL:CARD)
    .onClick(()=>{this.vm.filter=n}).responseRegion({x:0,y:-5,width:'100%',height:48})
  }

  @Builder
  controls() {
    RootHeading({text:'任务',subtitle:'共 '+this.active.length+' 项待办  ·  '+this.active.filter((v:TaskRow)=>v.urgent).length+' 项即将截止'}) {
        IconButton({icon:$r('app.media.ic_search'),label:'搜索',press:()=>{
          this.vm.showSearch=!this.vm.showSearch
          if (!this.vm.showSearch) this.vm.search=''
        }})
        IconButton({icon:$r('app.media.ic_filter'),label:'筛选和规划',press:()=>{}})
          .bindMenu([{value:'未安排',action:()=>{this.vm.filter=3}},{value:'已取消',action:()=>{this.vm.filter=4}},
            {value:'查看规划',action:()=>this.vm.go('plan')}])
    }
    Column({space:10}) {
      if (this.vm.showSearch || this.vm.search) {
        Search({value:this.vm.search,placeholder:'搜索名称、课程、地点或步骤'})
          .height(48).fontColor(TEXT).backgroundColor(CARD).onChange((v:string)=>{this.vm.search=v})
      }
      Scroll() {
        Row({space:8}) {
          this.chip('全部待办',0)
          this.chip('即将截止',1)
          this.chip('已完成',2)
          if(this.vm.filter===3) {this.chip('未安排',3)}
          if(this.vm.filter===4) {this.chip('已取消',4)}
          if (this.courses.length) {
            Button({type:ButtonType.Capsule}) {
              Row({space:4}) {
                Text(this.selectedCourse?this.selectedCourse.title:'全部课程').fontSize(14).fontWeight(FontWeight.Medium)
                  .fontColor(this.selectedCourse?Color.White:TEXT).maxLines(1).constraintSize({maxWidth:112})
                  .textOverflow({overflow:TextOverflow.Ellipsis})
                Glyph({icon:$r('app.media.ic_down'),px:14,tint:this.selectedCourse?Color.White:SUB})
              }
            }.height(38).padding({left:13,right:11}).backgroundColor(this.selectedCourse?FILL:CARD)
            .responseRegion({x:0,y:-5,width:'100%',height:48}).bindMenu(this.courseMenu())
          }
        }.height(48).alignItems(VerticalAlign.Center)
      }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%').align(Alignment.Start)
    }.width('100%').padding({left:GUTTER,right:GUTTER,bottom:10})
  }

  @Builder
  swipe(row:RepeatItem<TaskRow>) {
    Row({space:6}) {
      if(this.vm.filter!==2 && this.vm.filter!==4 && live(row.item.item.status)) {
        Button('取消').height(54).fontSize(15).padding(12).fontColor('#1D1D1F').backgroundColor($r('app.color.warning'))
        .onClick(()=>this.vm.remove(row.item.item.id,false))
      }
      Button('删除').height(54).fontSize(15).padding(12).fontColor(DANGER).backgroundColor($r('app.color.rose'))
        .onClick(()=>this.vm.remove(row.item.item.id,true))
    }.margin({left:6})
  }

  // Virtual rows are recycled. Read the live RepeatItem for text and actions alike.
  @Builder
  itemCard(row:RepeatItem<TaskRow>) {
    Column() {
      Row() {
        if (row.item.item.status!=='CANCELLED') {
          CircleAction({vm:this.vm,item:row.item.item,done:!live(row.item.item.status)})
        } else {
          Glyph({icon:$r('app.media.ic_close'),tint:SUB}).margin(12)
        }
        Column({space:7}) {
          Row({space:4}) {
            Text(row.item.item.title).fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT)
              .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
            if (row.item.risk || this.vm.data.missed[row.item.item.id]>=2) {
              Text(this.vm.data.missed[row.item.item.id]>=2?'核对进度':row.item.risk).fontSize(11).fontColor(DANGER).backgroundColor($r('app.color.rose'))
                .borderRadius(8).padding({left:6,right:6,top:3,bottom:3})
            }
          }.width('100%')
          if (row.item.subtitle) {
            Row({space:5}) {
              Glyph({icon:$r('app.media.ic_calendar'),px:15,tint:SUB})
              Text(row.item.subtitle).fontSize(13).fontColor(SUB).layoutWeight(1).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
            }.width('100%')
          }
          if (row.item.item.deadlineAt && row.item.next) {
            Text(dateTime(ms(row.item.item.deadlineAt),this.vm.zone)+' 截止').fontSize(13).fontColor(SUB)
          }
          if (row.item.item.estimatedMinutes && live(row.item.item.status) && !parts(this.vm.schedule,row.item.item.id).length) {
            Text('预计 '+duration(row.item.item.estimatedMinutes)+(row.item.missing>0?'  ·  待排 '+duration(row.item.missing):''))
              .fontSize(12).fontColor(SUB)
          }
        }.alignItems(HorizontalAlign.Start).layoutWeight(1).constraintSize({minHeight:48}).onClick(()=>this.vm.go('detail',row.item.item.id))
        if(row.item.next) {
          IconButton({icon:$r('app.media.ic_calendar'),label:'在课表查看'+row.item.item.title,px:18,
            press:()=>{if(row.item.next)this.vm.locate(row.item.next)}})
        } else if(live(row.item.item.status) && row.item.item.pendingTime?.localDate &&
          row.item.item.pendingTime?.startMinute!==null && row.item.item.pendingTime?.endMinute===null) {
          IconButton({icon:$r('app.media.ic_calendar'),label:'查看开始时间',px:18,
            press:()=>this.vm.locateStart(row.item.item)})
        }
      }.width('100%').padding({top:15,bottom:parts(this.vm.schedule,row.item.item.id).length?0:15,right:16,left:3})
      if (parts(this.vm.schedule,row.item.item.id).length) {
        Row({space:10}) {
          Progress({value:progress(this.vm.schedule,row.item.item.id),total:100,type:ProgressType.Linear})
            .color(BLUE).backgroundColor(LINE).style({strokeWidth:6}).layoutWeight(1)
          Text(progress(this.vm.schedule,row.item.item.id)+'%').fontSize(13).fontColor(SUB)
          Glyph({icon:$r('app.media.ic_down'),px:16,tint:SUB}).rotate({angle:this.expanded===row.item.item.id?180:0})
        }.width('100%').padding({left:51,right:16}).height(48)
        .onClick(()=>this.getUIContext().animateTo({duration:this.vm.motion(240)},()=>{
          this.expanded=this.expanded===row.item.item.id?'':row.item.item.id
        }))
        if (this.expanded===row.item.item.id) {
          ForEach(parts(this.vm.schedule,row.item.item.id),(x:Step)=>{
            Row() {
              CircleAction({vm:this.vm,item:row.item.item,stepId:x.id,done:x.status==='COMPLETED'})
              Text(x.title).fontSize(15).fontColor(TEXT).layoutWeight(1).constraintSize({minHeight:48}).onClick(()=>this.vm.go('detail',row.item.item.id))
              Text(duration(x.estimatedMinutes)).fontSize(12).fontColor(SUB)
            }.width('100%').padding({left:15,right:16})
          },(x:Step)=>x.id+'-'+x.revision)
        }
      }
    }.width('100%').backgroundColor(CARD).borderRadius(18).shadow({radius:10,offsetY:3,color:'#08092853'})
  }

  build() {
    Column() {
      this.controls()
      if (!this.rows.length) {
        Empty({title:this.vm.search?'没有匹配的任务':this.selectedCourse?'该课程下没有符合条件的任务':this.vm.filter===2?'还没有完成记录':this.vm.filter===0?'待办已清空':'没有符合条件的任务',
          info:this.vm.filter===0 && !this.vm.search && !this.selectedCourse?'从今日页导入通知，或在课表里添加安排。':'',
          icon:$r('app.media.ic_task')}).margin({top:50})
      }
      List({space:10}) {
        Repeat<TaskRow>(this.rows).each((row:RepeatItem<TaskRow>)=>{
          ListItem() {
            Column({space:10}) {
              if(this.vm.filter===0 && taskSection(this.rows,row.index)) {
                Text(taskSection(this.rows,row.index)).fontSize(19).fontWeight(FontWeight.Bold).fontColor(TEXT)
                  .width('100%').padding({top:6})
              }
              this.itemCard(row)
            }.width('100%')
          }.swipeAction({end:()=>{this.swipe(row)}})
            .transition(TransitionEffect.OPACITY.combine(TransitionEffect.translate({y:-10}))
              .animation({duration:this.vm.motion(270),curve:Curve.EaseOut}))
        }).key((r:TaskRow)=>r.item.id)
          .virtualScroll()
      }.scrollBar(BarState.Off).width('100%').layoutWeight(1).padding({left:GUTTER,right:GUTTER,bottom:20})
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
