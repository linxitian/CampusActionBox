import { photoAccessHelper } from '@kit.MediaLibraryKit'
import { fileUri } from '@kit.CoreFileKit'
import { pasteboard } from '@kit.BasicServicesKit'
import { Model, uuid } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { DraftRecord } from '../domain/State'
import { IMPORT_STAGES, ImportStage } from '../domain/ImportProgress'
import { dateTime, parseTime, localInput } from '../domain/Views'
import {
  BG, CARD, TEXT, INK, SUB, BLUE, DANGER, TINT, LINE, Glyph, IconButton, PageBar, MainButton, EntryField,
  MenuLine
} from './Kit'

@ComponentV2
export struct ImportPage {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local reference:string=''
  @Local expanded:boolean=false
  @Local saving:boolean=false

  aboutToAppear():void {
    if (!this.flow.record.version && !this.flow.record.text && this.vm.drafts.length===1) this.flow.load(this.vm.drafts[0])
    this.restoreInput()
  }
  aboutToDisappear():void {
    if (!this.flow.busy) this.flow.save().catch(()=>{})
  }
  restoreInput():void {
    this.reference=this.flow.record.referenceAt ? localInput(this.flow.record.referenceAt,this.vm.zone):''
    this.expanded=!!this.reference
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
      for (const path of imported) await this.vm.client.removeImage(path).catch(()=>{})
      this.flow.error=(e as Error).message || '未能读取图片，请重新选择'
    } finally {this.saving=false}
  }
  async remove(path:string):Promise<void> {
    this.flow.input(this.flow.record.text,this.flow.record.images.filter((p:string)=>p!==path),this.flow.record.referenceAt)
    await this.flow.save()
    if (!this.flow.record.lastInput?.images.includes(path)) await this.vm.client.removeImage(path)
  }
  async load(d?:DraftRecord):Promise<void> {
    if (this.flow.busy) return
    await this.flow.save()
    this.flow.load(d)
    this.restoreInput()
    if (d?.draft) await this.flow.resume()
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
              IconButton({icon:$r('app.media.ic_close'),px:16,tint:Color.White,base:'#94000000',
                label:'移除图片',press:()=>this.remove(path)}).scale({x:0.7,y:0.7})
            }
          },(path:string)=>path)
          if(this.flow.record.images.length<5) {
            Column({space:6}) {
              Glyph({icon:$r('app.media.ic_plus'),tint:INK,px:23})
              Text(this.flow.record.images.length?'继续添加':'选择图片').fontSize(13).fontColor(INK)
            }.justifyContent(FlexAlign.Center).width(92).height(94).backgroundColor(TINT)
              .borderRadius(12).border({width:1,style:BorderStyle.Dashed,color:'#65007AFF'})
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
      PageBar({vm:this.vm,title:'AI 导入',actionText:this.flow.record.version?'新建':'',
        enabledAction:!this.flow.busy,action:()=>this.load()})
      Scroll() {
        Column({space:14}) {
          if (this.flow.record.draft) {
            MainButton({label:this.flow.record.status==='READY'?'继续查看预览':'恢复上次的输入和预览',secondary:true,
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
            }.height(32).width('100%')
            TextArea({text:this.flow.record.text,placeholder:'输入通知、课表或一句待办，如“交表”…'})
              .fontSize(16).fontColor(TEXT).backgroundColor(BG).borderRadius(13).padding(12).height(156)
              .border({width:0.6,color:LINE}).maxLength(18000)
              .onChange((value:string)=>this.flow.input(value,this.flow.record.images,this.flow.record.referenceAt))
            PasteButton().fontSize(15).fontColor(INK).iconColor(INK).backgroundColor(TINT)
              .onClick((event:ClickEvent,result:PasteButtonOnClickResult)=>{
                if (result===PasteButtonOnClickResult.SUCCESS) this.paste()
                else this.vm.notify('未获得临时粘贴授权')
              })
          }.width('100%').padding(15).backgroundColor(CARD).borderRadius(18)
          this.photos()
          if (this.expanded) {
            EntryField({label:'原通知发布时间（可选）',hint:'年-月-日 时:分',value:this.reference,
              change:(v:string)=>{this.reference=v}})
          } else {
            Text('这是旧通知？补充发布时间').fontColor(INK).fontSize(14).width('100%').height(36)
              .onClick(()=>{this.expanded=true})
          }
          Text('仅在你发起识别时发送本次内容和必要日程。原图默认在确认或取消后移除。')
            .fontSize(13).fontColor(SUB).lineHeight(20).width('100%')
          if (this.vm.drafts.some(d=>d.id!==this.flow.record.id)) {
            Text('暂存的草稿').fontSize(18).fontWeight(FontWeight.Bold).fontColor(TEXT).width('100%')
            ForEach(this.vm.drafts.filter(d=>d.id!==this.flow.record.id),(d:DraftRecord)=>{
              MenuLine({title:d.text.slice(0,30) || (d.images.length?'图片识别':'整体规划'),
                detail:dateTime(d.updatedAt,this.vm.zone)+(d.status==='FAILED'?' · 可重试':''),
                icon:$r('app.media.ic_note'),press:()=>this.load(d)}).backgroundColor(CARD).borderRadius(15)
            },(d:DraftRecord)=>d.id+'-'+d.version)
          }
          if (this.flow.record.version) {
            Button('丢弃这份草稿').fontColor(DANGER).backgroundColor(Color.Transparent).height(48)
              .onClick(()=>this.vm.confirm('丢弃草稿？','会移除本次输入和暂存图片，已保存的日程不会改变。','丢弃',()=>this.flow.discard()))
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
          Button(this.flow.record.images.length?'保留原图，直接导入日程':'按原文直接导入日程').height(38).fontColor(INK).fontSize(14)
            .backgroundColor(Color.Transparent).onClick(()=>this.flow.simple())
        }
        MainButton({label:this.flow.busy || (this.saving?'正在读取图片':this.flow.error?'重试识别':'开始识别'),
          loading:!!this.flow.busy || this.saving,active:!!this.flow.record.text.trim() || this.flow.record.images.length>0,
          press:()=>this.submit()})
      }.padding({left:20,right:20,top:8,bottom:12}).width('100%')
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
