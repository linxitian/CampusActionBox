import { photoAccessHelper } from '@kit.MediaLibraryKit'
import { fileUri } from '@kit.CoreFileKit'
import { pasteboard } from '@kit.BasicServicesKit'
import { DraftRecord } from '../domain/State'
import { titleFor, captionFor, detailFor } from '../domain/SavedDrafts'
import { Model, uuid } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { IMPORT_STAGES, ImportStage } from '../domain/ImportProgress'
import { dateTime, parseTime, localInput } from '../domain/Views'
import {
  BG, CARD, TEXT, INK, SUB, BLUE, DANGER, TINT, LINE, Glyph, IconButton, PageBar, MainButton, EntryField,
} from './Kit'

@ComponentV2
export struct ImportPage {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Param focus:string=''
  private scroll:Scroller=new Scroller()
  private didFocus:boolean=false
  @Local expandedFor:string=''
  @Local saving:boolean=false

  @Computed
  get reference():string {
    const d=this.flow.record
    return d.referenceText ?? (d.referenceAt ? localInput(d.referenceAt,this.vm.zone):'')
  }
  aboutToDisappear():void {
    if (!this.flow.busy) this.flow.save().catch(()=>{})
  }

  @Builder
  saved(d:DraftRecord) {
    Row({space:6}) {
      Column({space:6}) {
        Row({space:9}) {
          Glyph({icon:d.images.length?$r('app.media.ic_photo'):d.manualPlan?$r('app.media.ic_calendar'):
            $r('app.media.ic_note'),px:18,tint:INK})
          Text(titleFor(d)).fontSize(16).fontWeight(FontWeight.Medium).fontColor(TEXT)
            .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
          if(this.flow.record.id===d.id) {
            Text('当前').fontSize(12).fontColor(INK).backgroundColor(TINT).borderRadius(7)
              .padding({left:6,right:6,top:3,bottom:3})
          }
        }.width('100%')
        if(captionFor(d,this.vm.zone)) {
          Text(captionFor(d,this.vm.zone)).fontSize(14).fontColor(TEXT).maxLines(2)
            .textOverflow({overflow:TextOverflow.Ellipsis}).width('100%')
        }
        Text(detailFor(d)).fontSize(13).fontColor(INK).width('100%')
        Text('暂存于 '+dateTime(d.updatedAt,this.vm.zone)).fontSize(13).fontColor(SUB)
      }.layoutWeight(1).alignItems(HorizontalAlign.Start).padding({left:16,top:14,bottom:14})
        .onClick(()=>this.flow.openDraft(d.id).then(()=>{
          if(d.status!=='READY')this.scroll.scrollEdge(Edge.Top)
        }))
      IconButton({icon:$r('app.media.ic_trash'),tint:SUB,px:18,label:'移除这份草稿',
        press:()=>this.vm.confirm('移除这份草稿？',titleFor(d)+' 的未确认内容会被移除，已保存的日程保持不变。','移除',
          ()=>this.flow.discardDraft(d.id))})
    }.width('100%').backgroundColor(CARD).borderRadius(16)
  }

  async paste():Promise<void> {
    try {
      const data=await pasteboard.getSystemPasteboard().getData()
      const text=data.getPrimaryText()
      if (!text) throw Error('剪贴板里没有文字')
      this.flow.input([this.flow.record.text,text].filter((s:string)=>!!s).join('\n'),this.flow.record.images,this.flow.record.referenceAt)
    } catch (e) {this.vm.notify('无法粘贴，请长按输入框使用系统粘贴')}
  }

  async addPhotos():Promise<void> {
    if (this.saving || this.flow.busy || this.flow.record.images.length>=5) return
    this.saving=true
    const imported:string[]=[]
    try {
      const options=new photoAccessHelper.PhotoSelectOptions()
      options.MIMEType=photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE
      options.maxSelectNumber=5-this.flow.record.images.length
      const result=await new photoAccessHelper.PhotoViewPicker().select(options)
      for (const path of result.photoUris) imported.push(await this.vm.client.saveImage(path,uuid()))
      this.flow.input(this.flow.record.text,this.flow.record.images.concat(imported),this.flow.record.referenceAt)
      await this.flow.save()
    } catch (e) {
      for (const path of imported) if(!this.flow.record.images.includes(path))await this.vm.client.removeImage(path).catch(()=>{})
      this.flow.error=(e as Error).message || '未能读取图片，请重新选择'
    } finally {this.saving=false}
  }
  async remove(path:string):Promise<void> {
    this.flow.input(this.flow.record.text,this.flow.record.images.filter((p:string)=>p!==path),this.flow.record.referenceAt)
    await this.flow.save()
    if (!this.vm.drafts.some(d=>d.images.includes(path) || d.lastInput?.images.includes(path)) &&
      !this.vm.data.sources.some(v=>v.images.includes(path))) await this.vm.client.removeImage(path)
  }
  async fresh():Promise<void> {
    if (this.flow.busy || this.saving)return
    try {
      await this.flow.save()
      this.flow.load()
    } catch(e){this.vm.failure(e as Error)}
  }
  submit():void {
    try {
      const ref=this.reference.trim()?parseTime(this.reference,this.vm.zone):null
      this.flow.input(this.flow.record.text,this.flow.record.images,ref)
      this.flow.analyze()
    } catch (e) {this.flow.error=(e as Error).message}
  }

  @Builder
  photos() {
    Column({space:12}) {
      Row({space:8}) {
        Glyph({icon:$r('app.media.ic_photo'),px:19})
        Text('截图与图片').fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT)
        Blank()
        Text(this.flow.record.images.length+' / 5').fontSize(13).fontColor(SUB)
      }.width('100%')
      Scroll() {
        Row({space:10}) {
          ForEach(this.flow.record.images,(path:string)=>{
            Stack({alignContent:Alignment.TopEnd}) {
              Image(fileUri.getUriFromPath(path)).width(92).height(94).borderRadius(12).objectFit(ImageFit.Cover)
                .onClick(()=>this.vm.go('image',path))
              Button({type:ButtonType.Normal}) {
                Stack() {
                  Glyph({icon:$r('app.media.ic_close'),px:16,tint:Color.White})
                }.width(32).height(32).backgroundColor('#AC000000').borderRadius(16)
              }.padding(0).height(48).width(48).backgroundColor(Color.Transparent)
                .accessibilityText('移除第'+(this.flow.record.images.indexOf(path)+1)+'张图片').onClick(()=>this.remove(path))
            }
          },(path:string)=>path)
          if(this.flow.record.images.length<5) {
            Column({space:6}) {
              Glyph({icon:$r('app.media.ic_plus'),tint:INK,px:23})
              Text(this.flow.record.images.length?'继续添加':'选择图片').fontSize(13).fontColor(INK)
            }.justifyContent(FlexAlign.Center).width(92).height(94).backgroundColor(TINT)
              .borderRadius(12).border({width:1,style:BorderStyle.Dashed,color:$r('app.color.photo_stroke')})
              .onClick(()=>this.addPhotos())
          }
        }
      }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off)
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }

  @Builder
  progressCard() {
    Column({space:8}) {
      ForEach(IMPORT_STAGES,(s:ImportStage)=>{
        Row({space:10}) {
          if (this.flow.completedStages.includes(s.id) || (s.id==='DONE' && this.flow.stage==='DONE')) {
            Stack() {
              Glyph({icon:$r('app.media.ic_check'),px:12,tint:Color.White})
            }.width(18).height(18).borderRadius(9).backgroundColor(BLUE)
          } else if (this.flow.stage===s.id) {
            LoadingProgress().width(18).height(18).color(BLUE)
          } else {
            Circle({width:16,height:16}).fill(Color.Transparent).stroke(LINE).strokeWidth(1.5).margin({left:1,right:1})
          }
          Text(s.label).fontSize(14)
            .fontWeight(this.flow.stage===s.id?FontWeight.Bold:FontWeight.Regular)
            .fontColor(this.flow.stage===s.id?INK:this.flow.completedStages.includes(s.id)?TEXT:SUB)
            .layoutWeight(1)
        }.width('100%').constraintSize({minHeight:22})
      },(s:ImportStage)=>s.id+'-'+(this.flow.stage===s.id?'active':this.flow.completedStages.includes(s.id)?'done':'idle'))
    }.width('100%').padding({left:16,right:16,top:12,bottom:12}).backgroundColor(CARD).borderRadius(16)
      .border({width:0.6,color:LINE})
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:'AI 导入',actionText:this.flow.record.version || this.flow.record.text?'新建':'',
        enabledAction:!this.flow.busy && !this.saving,action:()=>{this.fresh().then(()=>{this.scroll.scrollEdge(Edge.Top)})}})
      Scroll(this.scroll) {
        Column({space:14}) {
          if(this.flow.record.version || this.flow.record.text || this.flow.record.images.length) {
            Row({space:4}) {
              Text('输入自动保存在本机').fontSize(13).fontColor(SUB).layoutWeight(1)
              Button('暂存').fontSize(14).fontColor(INK).height(48).backgroundColor(TINT)
                .onClick(()=>this.flow.stash())
            }.width('100%')
          }
          if (this.flow.record.draft) {
            MainButton({label:this.flow.record.status==='READY'?'继续查看预览':'打开上次预览，保留当前输入',secondary:true,
              press:()=>this.flow.resume().catch((err:Error)=>this.vm.failure(err))})
          }
          Text('粘贴通知或上传截图，识别课程、任务和安排。确认前可以逐项修改。')
            .fontSize(15).lineHeight(23).fontColor(SUB).width('100%')
          Column({space:10}) {
            Row({space:8}) {
              Glyph({icon:$r('app.media.ic_note'),px:19})
              Text('文字内容').fontSize(17).fontWeight(FontWeight.Bold).fontColor(TEXT)
              Blank()
              if (this.flow.record.text) {
                IconButton({icon:$r('app.media.ic_close'),label:'清空文字',px:17,tint:SUB,
                  press:()=>this.flow.input('',this.flow.record.images,this.flow.record.referenceAt)})
              }
            }.constraintSize({minHeight:this.flow.record.text?48:32}).width('100%')
            TextArea({text:this.flow.record.text,placeholder:'输入通知、课表或一句待办，如“交表”…'})
              .fontSize(16).fontColor(TEXT).backgroundColor(BG).borderRadius(13).padding(12).height(156)
              .border({width:0.6,color:LINE}).maxLength(18000)
              .onChange((value:string)=>this.flow.input(value,this.flow.record.images,this.flow.record.referenceAt))
            PasteButton().height(48).fontSize(15).fontColor(INK).iconColor(INK).backgroundColor(TINT)
              .onClick((event:ClickEvent,result:PasteButtonOnClickResult)=>{
                if (result===PasteButtonOnClickResult.SUCCESS) this.paste()
                else this.vm.notify('未获得临时粘贴授权')
              })
          }.width('100%').padding(15).backgroundColor(CARD).borderRadius(18)
          this.photos()
          if (this.expandedFor===this.flow.record.id || this.reference) {
            EntryField({picker:'stamp',label:'原通知发布时间（可选）',hint:'年-月-日 时:分',value:this.reference,
              change:(v:string)=>{
                if(v!==this.reference) {
                  this.flow.reference(v)
                  this.expandedFor=this.flow.record.id
                }
              }})
          } else {
            Text('这是旧通知？补充发布时间').fontColor(INK).fontSize(14).width('100%').constraintSize({minHeight:48})
              .onClick(()=>{this.expandedFor=this.flow.record.id})
          }
          Text('仅在你发起识别时发送本次内容和必要日程。原图默认在确认或取消后移除。')
            .fontSize(13).fontColor(SUB).lineHeight(20).width('100%')
          if (this.vm.drafts.length) {
            Row() {
              Text('暂存的草稿').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT).layoutWeight(1)
              Text(this.vm.drafts.length+' 份').fontColor(SUB).fontSize(13)
            }.width('100%').margin({top:6})
              .onAreaChange((before:Area,area:Area)=>{
                if(this.focus==='drafts' && !this.didFocus && Number(area.position.y)>0){
                  this.didFocus=true
                  this.scroll.scrollTo({xOffset:0,yOffset:Math.max(0,Number(area.position.y)-8),animation:false})
                }
              })
            ForEach(this.vm.drafts,(d:DraftRecord)=>{this.saved(d)},(d:DraftRecord)=>
              d.id+'-'+d.version+'-'+(this.flow.record.id===d.id))
          }
        }.width('100%').padding({left:20,right:20,bottom:24})
          .enabled(!this.flow.busy && !this.saving)
      }.width('100%').layoutWeight(1).scrollBar(BarState.Off).align(Alignment.Top)
      Column({space:8}) {
        if (this.flow.busy && this.flow.stage) {
          this.progressCard()
        }
        if (this.flow.error) {
          Text(this.flow.error).fontColor(DANGER).fontSize(14).width('100%')
        }
        if ((this.flow.record.text.trim() || this.flow.record.images.length) && !this.flow.busy && !this.saving) {
          Button(this.flow.record.images.length?'保留原图，直接导入日程':'按原文直接导入日程').height(48).fontColor(INK).fontSize(14)
            .backgroundColor(Color.Transparent).onClick(()=>this.flow.simple())
        }
        MainButton({label:this.flow.busy || (this.saving?'正在读取图片':this.flow.error?'重试识别':'开始识别'),
          loading:!!this.flow.busy || this.saving,active:!!this.flow.record.text.trim() || this.flow.record.images.length>0,
          press:()=>this.submit()})
      }.padding({left:20,right:20,top:8,bottom:12}).width('100%')
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
