import { formInfo, formProvider } from '@kit.FormKit'
import { photoAccessHelper } from '@kit.MediaLibraryKit'
import { fileUri } from '@kit.CoreFileKit'
import { Model, Route, uuid } from '../app/Model'
import { copy, State, Options, emptyState } from '../domain/State'
import { numberField } from '../domain/Editor'
import { FILL, BG, CARD, TEXT, SUB, TINT, INK, DANGER, PageBar, MenuLine, EntryField, MainButton } from './Kit'

@ComponentV2
export struct Settings {
  @Require @Param vm:Model
  @Require @Param route:Route
  @Local options:Options=emptyState().options
  @Local nickname:string=''
  @Local fixed:string=''
  @Local due:string=''
  @Local task:string=''
  @Local course:string=''
  @Local base:string=''
  @Local token:string=''
  @Local statusText:string=''
  @Local fault:string=''
  @Local busy:boolean=false
  @Local avatar:string=''
  @Local picked:string=''
  private saved:boolean=false

  @Computed
  get heading():string {
    switch (this.route.id) {
      case 'notifications':return '提醒设置'
      case 'appearance':return '外观与显示'
      case 'connection':return 'AI 服务'
      case 'profile':return '个人资料'
      case 'about':return '关于校园行动箱'
      default:return '设置与个人偏好'
    }
  }

  aboutToAppear():void {
    this.options=copy(this.vm.data.options)
    this.nickname=this.options.nickname
    this.avatar=this.options.avatar
    this.fixed=String(this.options.fixedLead)
    this.due=String(this.options.dueLead)
    this.task=String(this.options.taskLead)
    this.course=String(this.options.courseLead)
    this.base=this.vm.client.address()
  }
  aboutToDisappear():void {
    if(!this.saved && this.picked) this.vm.client.removeImage(this.picked).catch(()=>{})
  }
  async chooseAvatar():Promise<void> {
    try {
      const options=new photoAccessHelper.PhotoSelectOptions()
      options.maxSelectNumber=1
      options.MIMEType=photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE
      const chosen=await new photoAccessHelper.PhotoViewPicker().select(options)
      if(!chosen.photoUris.length)return
      const path=await this.vm.client.saveImage(chosen.photoUris[0],uuid())
      if (this.picked) await this.vm.client.removeImage(this.picked)
      this.picked=path
      this.avatar=fileUri.getUriFromPath(path)
    } catch (e) {this.fault=(e as Error).message}
  }
  async save():Promise<void> {
    if(this.busy)return
    this.busy=true
    this.fault=''
    try {
      const v=copy(this.vm.data.options)
      if(this.route.id==='connection') {
        const capabilities=await this.vm.client.save(this.base,this.token)
        this.statusText='文字'+(capabilities.text?'可用':'未配置')+'，图片'+(capabilities.vision?'可用':'未配置')+
          '，规划'+(capabilities.solver?'可用':'未配置')
        this.token=''
        return
      } else if (this.route.id==='notifications') {
        v.fixedLead=numberField(this.fixed,-1,43200,'明确时间提前量')
        v.dueLead=numberField(this.due,-1,43200,'截止提前量')
        v.taskLead=numberField(this.task,-1,43200,'执行提前量')
        v.courseLead=numberField(this.course,-1,43200,'课前提前量')
        v.overdue=this.options.overdue
        v.notifyChanges=this.options.notifyChanges
      } else if(this.route.id==='appearance') {
        v.theme=this.options.theme
        v.view=this.options.view
        v.weekStart=this.options.weekStart
        v.reducedMotion=this.options.reducedMotion
      } else if(this.route.id==='profile') {
        v.nickname=this.nickname.trim().slice(0,30) || '我的校园'
        v.avatar=this.avatar
      } else return
      await this.vm.local((state:State)=>{state.options=v})
      this.saved=true
      if (this.options.avatar && this.options.avatar!==v.avatar) {
        const uri=new fileUri.FileUri(this.options.avatar)
        await this.vm.client.removeImage(uri.path).catch(()=>{})
      }
      this.vm.back()
      this.vm.notify('设置已保存')
    } catch (e) {this.fault=(e as Error).message}
    finally {this.busy=false}
  }

  update(mutate:(o:Options)=>void):void {
    const next=copy(this.options)
    mutate(next)
    this.options=next
  }

  openCard():void {
    const bundle=this.vm.context?.abilityInfo.bundleName
    if(!bundle) return
    try {
      const params:Record<string,Object>={
        'ohos.extra.param.key.form_dimension':formInfo.FormDimension.Dimension_2_4,
        'ohos.extra.param.key.form_name':'NextAction',
        'ohos.extra.param.key.module_name':'entry'
      }
      formProvider.openFormManager({bundleName:bundle,abilityName:'CampusForm',parameters:params})
    } catch (_) {this.vm.notify('这台设备暂时不能显示桌面卡片管理器')}
  }

  @Builder
  root() {
    Column() {
      MenuLine({title:'学期与节次',detail:this.vm.schedule.semesters.find(t=>t.id===this.vm.data.options.termId)?.name || '设置教学周和课程时间',
        icon:$r('app.media.ic_cap'),press:()=>this.vm.go('settings','term')})
      MenuLine({title:'日常作息',detail:'工作日、周末、用餐与休息',icon:$r('app.media.ic_clock'),
        press:()=>this.vm.go('settings','schedule')})
      MenuLine({title:'学习与规划',detail:'每日上限、分段、休息与移动时间',icon:$r('app.media.ic_calendar'),
        press:()=>this.vm.go('settings','study')})
    }.width('100%').backgroundColor(CARD).borderRadius(18)
    Column() {
      MenuLine({title:'提醒设置',detail:this.vm.notificationNote,icon:$r('app.media.ic_bell'),
        press:()=>this.vm.go('settings','notifications')})
      MenuLine({title:'外观与显示',detail:'颜色、课表视图、减少动效',icon:$r('app.media.ic_moon'),
        press:()=>this.vm.go('settings','appearance')})
      MenuLine({title:'桌面卡片',detail:'查看下一项安排，轻点进入详情',icon:$r('app.media.ic_home'),
        press:()=>this.openCard()})
      MenuLine({title:'个人资料',detail:this.vm.data.options.nickname,icon:$r('app.media.ic_person'),
        press:()=>this.vm.go('settings','profile')})
    }.width('100%').backgroundColor(CARD).borderRadius(18)
    Column() {
      MenuLine({title:'AI 服务',detail:this.vm.client.configured()?'已配置，点按检查连接':'配置地址和客户端访问令牌',
        icon:$r('app.media.ic_layers'),press:()=>this.vm.go('settings','connection')})
      MenuLine({title:'数据与隐私',detail:'导入导出、识别记录、原图与数据清理',icon:$r('app.media.ic_shield'),
        press:()=>this.vm.go('settings','privacy')})
      MenuLine({title:'初始设置引导',detail:'重新选择学习节奏和常用设置',
        icon:$r('app.media.ic_home'),press:()=>this.vm.go('welcome')})
      MenuLine({title:'关于校园行动箱',icon:$r('app.media.ic_info'),press:()=>this.vm.go('settings','about')})
    }.width('100%').backgroundColor(CARD).borderRadius(18)
  }

  @Builder
  notifications() {
    Column({space:12}) {
      Text(this.vm.notificationNote || '正在检查通知权限').fontColor(TEXT).fontSize(16).width('100%')
      if (!this.vm.notifications) {
        MainButton({label:'开启系统提醒',secondary:true,press:()=>this.vm.permission()})
      }
      Text('未开启或系统限制提醒数量时，仍可在应用内查看。错过的触发时间不会补发。')
        .fontSize(14).fontColor(SUB).width('100%').lineHeight(21)
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
    Column({space:14}) {
      Text('提前时间（分钟）').fontColor(TEXT).fontWeight(FontWeight.Bold).fontSize(18).width('100%')
      Text('0 表示准时提醒，-1 表示关闭。').fontColor(SUB).fontSize(14).width('100%')
      EntryField({label:'会议、考试等明确时间的安排',value:this.fixed,change:(s:string)=>{this.fixed=s}})
      EntryField({label:'课前',value:this.course,change:(s:string)=>{this.course=s}})
      EntryField({label:'执行任务前',value:this.task,change:(s:string)=>{this.task=s}})
      EntryField({label:'截止前',value:this.due,change:(s:string)=>{this.due=s}})
      Row() {
        Text('到期提示').fontSize(16).fontColor(TEXT).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.options.overdue}).width(36).height(20)
          .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('到期提示').onChange((value:boolean)=>{
          this.update((o:Options)=>{o.overdue=value})
        })
      }.width('100%').constraintSize({minHeight:48})
      Row() {
        Text('重要规划变化').fontSize(16).fontColor(TEXT).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.options.notifyChanges}).width(36).height(20)
          .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('重要规划变化提醒').onChange((value:boolean)=>{
          this.update((o:Options)=>{o.notifyChanges=value})
        })
      }.width('100%').constraintSize({minHeight:48})
    }.width('100%').backgroundColor(CARD).borderRadius(18).padding(16)
  }

  @Builder
  appearance() {
    Column({space:16}) {
      Text('颜色模式').fontColor(TEXT).fontSize(17).fontWeight(FontWeight.Medium).width('100%')
      Row({space:6}) {
        ForEach(['跟随系统','浅色','深色'],(label:string,index:number)=>{
          Button(label).fontSize(14).padding(5).layoutWeight(1).height(48)
            .fontColor(this.options.theme===['system','light','dark'][index]?Color.White:INK)
            .backgroundColor(this.options.theme===['system','light','dark'][index]?FILL:TINT)
            .onClick(()=>this.update((o:Options)=>{o.theme=['system','light','dark'][index]}))
        })
      }.width('100%')
      Row() {
        Text('课表默认视图').fontSize(16).fontColor(TEXT).layoutWeight(1)
        Select([{value:'周视图'},{value:'日视图'}])
          .accessibilityText('课表默认视图，'+(this.options.view==='week'?'周视图':'日视图')).height(48).value(this.options.view==='week'?'周视图':'日视图')
          .onSelect((index:number)=>this.update((o:Options)=>{o.view=index?'day':'week'}))
      }.width('100%')
      Row() {
        Text('每周开始于').fontSize(16).fontColor(TEXT).layoutWeight(1)
        Select([{value:'周一'},{value:'周日'}])
          .accessibilityText('每周开始于'+(this.options.weekStart===1?'周一':'周日')).height(48).value(this.options.weekStart===1?'周一':'周日')
          .onSelect((index:number)=>this.update((o:Options)=>{o.weekStart=index?7:1}))
      }.width('100%')
      Row() {
        Text('减少动态效果').fontSize(16).fontColor(TEXT).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.options.reducedMotion}).width(36).height(20)
          .responseRegion({x:-6,y:-14,width:48,height:48}).accessibilityText('减少动态效果').onChange((v:boolean)=>{
          this.update((o:Options)=>{o.reducedMotion=v})
        })
      }.width('100%').constraintSize({minHeight:48})
    }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
  }
  build() {
    Column() {
      PageBar({vm:this.vm,title:this.heading})
      Scroll() {
        Column({space:16}) {
          if (!this.route.id) {
            this.root()
          } else if (this.route.id==='appearance') {
            this.appearance()
          } else if (this.route.id==='notifications') {
            this.notifications()
          } else if (this.route.id==='profile') {
            Image(this.avatar || $r('app.media.cab_icon')).width(86).height(86).borderRadius(28)
            Button('从相册选择头像').height(48).fontColor(INK).backgroundColor(TINT).onClick(()=>this.chooseAvatar())
            if (this.avatar) {
              Button('恢复默认头像').height(48).backgroundColor(Color.Transparent).fontColor(SUB).onClick(()=>{this.avatar=''})
            }
            EntryField({label:'昵称',value:this.nickname,hint:'我的校园',change:(s:string)=>{this.nickname=s}})
              .padding(16).backgroundColor(CARD).borderRadius(18)
          } else if (this.route.id==='connection') {
            Column({space:16}) {
              EntryField({label:'计算服务地址',hint:'HTTPS 地址，包含 /api/v1',value:this.base,change:(v:string)=>{this.base=v}})
              EntryField({label:'客户端访问令牌',hint:this.vm.client.configured()?'已保存，留空沿用':'请填写客户端令牌',
                secret:true,value:this.token,change:(v:string)=>{this.token=v}})
              Text('只连接你信任的计算服务。模型密钥由服务端保管，不要粘贴到这里。')
                .width('100%').fontSize(14).lineHeight(21).fontColor(SUB)
              if (this.statusText) {Text(this.statusText).fontColor(INK).fontSize(15)}
            }.width('100%').padding(16).backgroundColor(CARD).borderRadius(18)
          } else if (this.route.id==='about') {
            Image($r('app.media.cab_icon')).width(84).height(84).borderRadius(20).margin({top:28})
            Text('校园行动箱').fontColor(TEXT).fontSize(26).fontWeight(FontWeight.Bold)
            Text('CampusActionBox').fontSize(14).fontColor(SUB)
            Text('课程、任务和日程保存在本机。AI 协助整理信息与估时，时间安排由程序检查。首次方案需要确认，后续调整可在变更记录中查看与撤销。')
              .fontColor(SUB).fontSize(16).lineHeight(25).padding(16).backgroundColor(CARD).borderRadius(18)
          }
        }.width('100%').padding({left:20,right:20,bottom:24})
      }.align(Alignment.Top).width('100%').layoutWeight(1).scrollBar(BarState.Off)
      if (this.fault) {Text(this.fault).fontColor(DANGER).fontSize(14).width('90%')}
      if (this.route.id && this.route.id!=='about') {
        MainButton({label:this.route.id==='connection'?'保存并检查连接':'保存设置',loading:this.busy,press:()=>this.save()})
          .padding({left:20,right:20,top:8,bottom:12})
      }
    }.width('100%').height('100%').backgroundColor(BG)
  }
}
