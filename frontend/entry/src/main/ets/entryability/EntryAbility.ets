import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { window } from '@kit.ArkUI'
import { PRODUCT_NAME, DEBUG } from 'BuildProfile'
import { FrameProbe } from '../app/FrameProbe'
import { launch } from '../app/Launch'

export default class EntryAbility extends UIAbility {
  private stage?:window.WindowStage
  private frameProbe?:FrameProbe
  onCreate(want:Want, launchParam:AbilityConstant.LaunchParam):void {
    this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET)
    launch.receive(want)
  }

  onNewWant(want:Want, launchParam:AbilityConstant.LaunchParam):void {
    if (DEBUG && String(PRODUCT_NAME)==='qa' && this.context.abilityInfo.bundleName.endsWith('.qa') &&
      this.stage && want.parameters?.['campusMeasure']) {
      const command=want.parameters['campusMeasure']
      if (command==='start') {
        if (!this.frameProbe) this.frameProbe=new FrameProbe()
        this.frameProbe.start(this.stage.getMainWindowSync())
      }
      if (command==='finish') this.frameProbe?.report(this.context.filesDir).catch(()=>{
        hilog.error(0x123,'CampusQA','Frame report unavailable')
      })
      return
    }
    launch.receive(want)
  }

  onWindowStageCreate(stage:window.WindowStage):void {
    this.stage=stage
    stage.loadContent('pages/Index',(err)=>{
      if (err.code) hilog.error(0x123,'Campus','Unable to display main window %{public}d',err.code)
    })
  }

  onForeground():void { launch.foreground() }
  onBackground():void { launch.background() }
  onWindowStageDestroy():void {
    this.frameProbe?.stop()
    this.stage=undefined
  }
  onDestroy():void { launch.detach() }
}
