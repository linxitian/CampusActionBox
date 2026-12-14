import { Want } from '@kit.AbilityKit'
import { uniformTypeDescriptor } from '@kit.ArkData'
import { validImageUri } from '../domain/Share'
import { systemShare } from '@kit.ShareKit'
import { Model, Route, uuid } from './Model'
import { ImportFlow } from './ImportFlow'
import { shouldWelcome } from '../domain/Setup'
import { Reminder } from '../domain/State'

function imageType(utd:string):boolean {
  if(!utd)return false
  if(utd.startsWith('image/'))return true
  try {
    return uniformTypeDescriptor.getTypeDescriptor(utd).belongsTo(uniformTypeDescriptor.UniformDataType.IMAGE)
  } catch (_) { return false }
}

class LaunchBridge {
  private pending:Want[]=[]
  private vm?:Model
  private flow?:ImportFlow
  private consuming:boolean=false

  connect(vm:Model,flow:ImportFlow):void {
    this.vm=vm
    this.flow=flow
    if(vm.ready && !this.pending.length && !vm.path.size() && shouldWelcome(vm.data,vm.drafts)) vm.go('welcome')
    this.process()
  }

  detach():void {
    this.vm=undefined
    this.flow=undefined
  }

  receive(want:Want):void {
    if(want.action!=='ohos.want.action.sendData' && want.action!=='ohos.want.action.sendMultipleData' &&
      !want.parameters?.['campusItemId'] && !want.parameters?.['campusOpen'])return
    this.pending.push(want)
    this.process()
  }

  background():void {
    const flow=this.flow
    if(flow && !flow.busy)flow.save().catch((err:Error)=>this.vm?.failure(err))
  }

  foreground():void {
    this.vm?.resume()
    this.process()
  }

  private async process():Promise<void> {
    const vm=this.vm,flow=this.flow
    if (!vm || !flow || !vm.ready || vm.replacing || this.consuming)return
    this.consuming=true
    try {
      while (this.pending.length) {
        const want=this.pending.shift()!
        if (want.action==='ohos.want.action.sendData' || want.action==='ohos.want.action.sendMultipleData') {
          await this.share(vm,flow,want)
        } else {
          const id=String(want.parameters?.['campusItemId'] ?? '')
          const reminder=String(want.parameters?.['campusReminder'] ?? '')
          if (reminder) await vm.repo?.refreshReminders(Date.now(),(rows:Reminder[])=>{
            const r=rows.find(x=>x.key===reminder && x.itemId===id)
            if (r) r.readAt=Date.now()
          })
          if (id && vm.item(id) && !vm.data.deleted[id]) {
            const stack=vm.path.getAllPathName()
            const last=stack.length-1
            const open=last>=0 && stack[last]==='detail'?vm.path.getParamByIndex(last) as Route:undefined
            if (open?.id!==id)vm.go('detail',id)
          }
          else if(id) vm.notify('这项内容已移除')
          else {vm.path.clear();vm.select(0)}
        }
      }
    } catch (e) {vm.failure(e as Error)}
    finally {this.consuming=false}
  }

  private async share(vm:Model,flow:ImportFlow,want:Want):Promise<void> {
    const text:string[]=[]
    const images:string[]=[]
    let hasTypedUri=false
    try {
      const records=(await systemShare.getSharedData(want)).getRecords()
      for(const r of records) {
        if (r.content) text.push(r.content)
        if(r.uri) {
          if(r.utd)hasTypedUri=true
          if(imageType(r.utd || want.type || '') && !images.includes(r.uri))images.push(r.uri)
        }
      }
    } catch (_) {}
    if (!text.length || !images.length) {
      const value=want.parameters?.['ability.params.text'] ?? want.parameters?.['ohos.extra.param.key.content']
      if (!text.length && typeof value==='string' && value.trim()) text.push(value)
      const allowImage=!hasTypedUri && imageType(want.type ?? '')
      const stream=images.length || !allowImage?undefined:want.parameters?.['ability.params.stream']
      if (typeof stream==='string')images.push(stream)
      else if (Array.isArray(stream)) for (const uri of stream as string[]) {
        if (typeof uri==='string') images.push(uri)
      }
      if (!images.length && want.uri && allowImage) images.push(want.uri)
    }
    if (images.length>5 || text.join('').length>18000) throw Error('每次最多 5 张图片、18000 个文字，请分批分享')
    if (!text.length && !images.length) throw Error('分享中没有可用的文字或图片')
    if (flow.busy) throw Error('请等待本次识别完成后再分享')
    await flow.save()
    const paths:string[]=[]
    try {
      for(const uri of images) {
        if (!validImageUri(uri)) throw Error('请从相册或文件管理器重新分享图片')
        paths.push(await vm.client.saveImage(uri,uuid()))
      }
    } catch (e) {
      for (const path of paths) await vm.client.removeImage(path).catch(()=>{})
      throw Error('部分图片无法读取，请从相册重新选择')
    }
    flow.load()
    flow.input(text.join('\n'),paths,null)
    await flow.save()
    vm.path.clear(false)
    vm.select(0)
    vm.go('import')
  }
}

export const launch=new LaunchBridge()
