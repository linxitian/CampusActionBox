import { window } from '@kit.ArkUI'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { writeBytes } from '../data/Client'

// Only activated in the QA product by an explicit measurement command.
// Window callbacks are UI redraw events, not hardware compositor statistics.
export class FrameProbe {
  private samples:number[][]=[]
  private active:boolean=false
  private handle?:window.Window
  private listener=(v:window.FrameMetrics):void=>{
    if (!this.active) return
    if (this.samples.length>=7200) {
      this.stop()
      return
    }
    this.samples.push([v.vsyncTimestamp,v.inputHandlingDuration,v.layoutMeasureDuration])
  }
  start(handle:window.Window):void {
    this.stop()
    this.samples=[]
    try {
      handle.on('frameMetricsMeasured',this.listener)
      this.active=true
      this.handle=handle
    } catch (_) {hilog.warn(0x123,'CampusQA','Frame metrics unsupported')}
  }
  stop():void {
    if (this.active) {
      try {this.handle?.off('frameMetricsMeasured',this.listener)} catch (_) {}
    }
    this.active=false
    this.handle=undefined
  }
  async report(dir:string):Promise<void> {
    this.stop()
    const data=JSON.stringify(this.samples)
    this.samples=[]
    await writeBytes(dir+'/cab-metrics.json',data)
  }
}
