import { fileUri } from '@kit.CoreFileKit'
import { Model, action, Route } from '../app/Model'
import { ImportFlow } from '../app/ImportFlow'
import { launch } from '../app/Launch'
import { chooseBackup, exportBackup } from '../data/Transfer'
import { State, Source } from '../domain/State'
import { defaults, originalPaths } from '../domain/Backup'
import { dateTime } from '../domain/Views'
import { BG, CARD, TEXT, SUB, INK, DANGER, PageBar, MenuLine, SectionTitle, GUTTER, SECTION_GAP } from './Kit'

@ComponentV2
export struct SourceInfo {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Computed
  get source():Source|undefined {
    return this.vm.data.sources.find(v=>v.id===this.vm.data.sourceIds[this.route.id])
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:'原始信息'})
      Scroll() {
        Column({space:14}) {
          if (this.source) {
            Text('导入于 '+dateTime(this.source?.time ?? this.vm.now,this.vm.zone)).fontColor(SUB).fontSize(14).width('100%')
            if (this.source?.text) {
              Text(this.source?.text ?? '').fontColor(TEXT).fontSize(16).lineHeight(25).padding(16)
                .width('100%').backgroundColor(CARD).borderRadius(18).copyOption(CopyOptions.LocalDevice)
            }
            ForEach(this.source?.images ?? [],(p:string)=>{
              Image(fileUri.getUriFromPath(p)).width('100%').height(210).objectFit(ImageFit.Contain)
                .backgroundColor(CARD).borderRadius(16).onClick(()=>this.vm.go('image',p))
            },(p:string)=>p)
          } else {
            Text('原始信息已清理').fontColor(SUB).fontSize(15)
          }
        }.padding({left:GUTTER,right:GUTTER,bottom:26}).width('100%')
      }.layoutWeight(1).width('100%').align(Alignment.Top)
    }.width('100%').height('100%').backgroundColor(BG)
  }
}

@ComponentV2
export struct Privacy {
  @Require @Param vm:Model
  @Require @Param flow:ImportFlow
  @Local working:string=''
  @Local result:string=''
  @Local error:string=''

  @Computed
  get originals():number {
    return this.vm.data.sources.reduce((n:number,s:Source)=>n+s.images.length,0)
  }
  @Computed
  get notices():number {return this.vm.data.sources.filter(s=>s.text.length>0).length}

  async run(label:string,work:()=>Promise<string>):Promise<void> {
    if (this.working || this.vm.replacing) return
    if (this.flow.busy) {
      this.error='请等待导入处理结束后再试'
      return
    }
    this.working=label
    this.result=''
    this.error=''
    try {
      this.result=await work()
      if(this.result) this.vm.notify(this.result)
    } catch (e) {
      this.error=(e as Error).message || '操作未完成，请稍后重试'
      this.vm.failure(e as Error)
    } finally {this.working=''}
  }

  async cleanFiles():Promise<number> {
    if (!this.vm.repo) return 0
    const paths=originalPaths(this.vm.data,await this.vm.repo.drafts())
    for (const path of this.flow.record.images) paths.add(path)
    for (const path of this.flow.record.lastInput?.images ?? []) paths.add(path)
    return this.vm.client.discardUnused(paths,this.vm.data.options.avatar)
  }

  retention(keep:boolean):void {
    if(this.vm.data.options.keepImages===keep)return
    this.run('保存设置',async()=>{
      await this.vm.local((s:State)=>{s.options.keepImages=keep})
      return keep?'新导入的原图将保存在本机':'以后确认时将自动移除原图'
    })
  }

  removeOriginals(all:boolean):void {
    const title=all?'清除已导入的原文和原图？':'清除已导入的原图？'
    this.vm.confirm(title,all?'同时清除已保存的 AI 对话。保留正式日程、去重指纹、未确认草稿和系统相册。此操作无法撤销。':'保留正式日程、去重指纹和未确认草稿。不会删除系统相册中的图片。此操作无法撤销。','清除',()=>{
      this.run('清理本机副本',async()=>{
        await this.vm.local((s:State)=>{
          if (all) s.threads=[]
          for(const source of s.sources) {
            source.images=[]
            if(all)source.text=''
          }
        })
        await this.cleanFiles()
        return '已清理本机副本'
      })
    })
  }

  recover(raw:string|null,base:number):void {
    this.run(raw?'正在恢复':'正在删除',async()=>{
      await this.flow.save()
      try {
        await this.vm.replaceData(raw,base)
        this.flow.load()
        return ''
      } finally {launch.foreground()}
    })
  }
  restore():void {
    this.run('读取备份',async()=>{
      const chosen=await chooseBackup(this.vm.context!,this.vm.zone)
      if (!chosen) return ''
      const base=this.vm.schedule.revision
      this.vm.confirm('用备份替换本机数据？',chosen.description+'将替换当前日程、设置和历史，清除本机草稿、原图、头像和旧变更。保留服务连接。此操作无法撤销。',
        '替换并恢复',()=>this.recover(chosen.raw,base))
      return ''
    })
  }
  reset():void {
    this.vm.confirm('重置设置？','恢复默认作息、规划、提醒和外观。保留个人资料、学期和已保存内容，将重新核对日程。','恢复默认',()=>{
      this.run('恢复默认设置',async()=>{
        const a=action(this.vm.data,'RESET','已重置设置','','PREFERENCE_CHANGED')
        if (await this.vm.commit(a,(s:State)=>defaults(s),false)) {
          this.vm.applyTheme()
          this.vm.single=false
          return '已重置设置'
        }
        return ''
      })
    })
  }

  deleteData():void {
    const base=this.vm.schedule.revision
    this.vm.confirm('删除全部个人数据？','将取消本应用的提醒，清除日程、完成记录、草稿、头像、原图、设置和连接令牌。已导出的备份不会被删除。此操作无法撤销。',
      '删除全部',()=>this.recover(null,base))
  }

  build() {
    Column() {
      PageBar({vm:this.vm,title:'数据与隐私'})
      Scroll() {
        Column({space:SECTION_GAP}) {
          Column({space:8}) {
            Text('本机保存').fontWeight(FontWeight.Bold).fontSize(19).fontColor(TEXT).width('100%')
            Text('日程与草稿保存在本机加密数据库。主动识别、拆解或调整时，服务会使用相关输入、任务信息和最近对话。后台重排只发送时间与约束，模型仅收到匿名工作量摘要。')
              .fontSize(14).lineHeight(22).fontColor(SUB).width('100%')
          }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
          Column() {
            MenuLine({title:'导出备份',icon:$r('app.media.ic_export'),detail:'日程、完成记录和设置。文件为明文，请妥善保管。',press:()=>{
              this.run('导出备份',async()=>await exportBackup(this.vm.context!,this.vm.data)?'备份已保存':'')
            }})
            MenuLine({title:'从备份恢复',icon:$r('app.media.ic_copy'),detail:'选择 JSON 文件，校验并确认后替换',press:()=>this.restore()})
            MenuLine({title:'管理完成记录',icon:$r('app.media.ic_chart'),detail:'查看实际用时、恢复或删除记录',press:()=>this.vm.go('history')})
          }.width('100%').backgroundColor(CARD).borderRadius(18)
          SectionTitle({title:'识别与存储',small:true})
          Column() {
            Row({space:12}) {
              Column({space:5}) {
                Text('确认后保留原图').fontColor(TEXT).fontSize(17)
                Text('保存在应用私有目录，不写入备份').fontColor(SUB).fontSize(13)
              }.alignItems(HorizontalAlign.Start).layoutWeight(1)
              Toggle({type:ToggleType.Switch,isOn:this.vm.data.options.keepImages}).width(36).height(20)
                .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('确认后保留原图')
                .onChange((v:boolean)=>this.retention(v))
            }.width('100%').padding(16)
            MenuLine({title:'清除已保存原图',detail:this.originals+' 张',icon:$r('app.media.ic_photo'),
              press:()=>this.removeOriginals(false)}).enabled(this.originals>0).opacity(this.originals?1:0.6)
            MenuLine({title:'清除全部原始信息',detail:this.notices+' 份原文、'+this.originals+' 张图片',
              icon:$r('app.media.ic_note'),press:()=>this.removeOriginals(true)})
              .enabled(!!(this.notices || this.originals)).opacity(this.notices || this.originals?1:0.6)
            MenuLine({title:'清空已保存的 AI 对话',detail:'不影响日程、偏好和未确认的草稿',icon:$r('app.media.ic_layers'),
              press:()=>this.vm.confirm('清空已保存的 AI 对话？','会清除本机已保存的任务、规划和偏好对话。未确认的草稿可在预览中单独清空。','清除',()=>{
                this.run('清空对话',async()=>{
                  await this.vm.local((s:State)=>{s.threads=[]})
                  return '已清空保存的对话'
                })
              })})
            MenuLine({title:'清理缓存',detail:'移除未引用的图片和已处理队列',icon:$r('app.media.ic_layers'),press:()=>{
              this.run('清理缓存',async()=>{
                await this.vm.repo?.cleanCache()
                const n=await this.cleanFiles()
                return '已清理缓存，移除 '+n+' 张无用图片'
              })
            }})
          }.width('100%').backgroundColor(CARD).borderRadius(18)
          Column() {
            MenuLine({title:'重置设置',icon:$r('app.media.ic_refresh'),press:()=>this.reset()})
            MenuLine({title:'删除全部个人数据',destructive:true,icon:$r('app.media.ic_trash'),press:()=>this.deleteData()})
          }.width('100%').backgroundColor(CARD).borderRadius(18)
          Text('备份不包含原始通知、图片、草稿、头像、服务令牌和历史变更。恢复后会根据当前日期核对时段和提醒。')
            .fontSize(13).lineHeight(21).fontColor(SUB).width('100%')
        }.padding({left:GUTTER,right:GUTTER,bottom:28}).width('100%').enabled(!this.working)
      }.layoutWeight(1).width('100%').align(Alignment.Top).scrollBar(BarState.Off)
      if (this.working || this.error) {
        Text(this.working || this.error).fontSize(14).fontColor(this.error?DANGER:INK).padding(14).width('100%')
      }
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
