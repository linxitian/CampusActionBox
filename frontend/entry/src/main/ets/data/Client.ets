import { common } from '@kit.AbilityKit'
import { http } from '@kit.NetworkKit'
import { fileIo as fs, fileUri } from '@kit.CoreFileKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { util } from '@kit.ArkTS'
import { Capabilities, ChatTurn, BreakdownRequest, BreakdownResult, Item, Draft, PlanRequest, PlanResult, Preferences, PreferenceRequest,
  PreferenceResult, RefineRequest, Snapshot, TextInput, Error as WireError } from '../domain/Contracts'
import { ImportClient } from '../domain/ImportRequests'
import { retryDelay } from './Retry'
import { matches } from '../domain/Shapes'
import { CancelHandle, ImportStage, ImportStreamParser } from '../domain/ImportProgress'
import { DraftRecord, copy } from '../domain/State'
import { iso } from '../domain/Time'

interface Access {
  base:string
  token:string
}

export async function readBytes(path:string,max:number):Promise<ArrayBuffer> {
  const f=await fs.open(path,fs.OpenMode.READ_ONLY)
  try {
    const n=(await fs.stat(f.fd)).size
    if (n>max || n<1) throw Error('文件为空或超过大小限制')
    const buffer=new ArrayBuffer(n)
    const length=await fs.read(f.fd,buffer)
    if (length!==n) throw Error('文件读取不完整，请重新选择')
    return buffer
  } finally {
    await fs.close(f)
  }
}

export async function writeBytes(path:string,content:ArrayBuffer|string):Promise<void> {
  const f=await fs.open(path,fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC)
  try {
    const bytes=typeof content==='string'?new util.TextEncoder().encodeInto(content).buffer as ArrayBuffer:content
    if (await fs.write(f.fd,bytes)!==bytes.byteLength) throw Error('文件写入不完整，请重试')
    await fs.fsync(f.fd)
  } finally {
    await fs.close(f)
  }
}

function mimeOf(buffer:ArrayBuffer):string {
  const b=new Uint8Array(buffer)
  if(b[0]===0x89 && b[1]===0x50 && b[2]===0x4e && b[3]===0x47) return 'image/png'
  if(b[0]===0xff && b[1]===0xd8) return 'image/jpeg'
  if(b[0]===82 && b[1]===73 && b[8]===87 && b[9]===69) return 'image/webp'
  throw Error('请选择 PNG、JPEG 或 WebP 截图')
}

export class Client implements ImportClient {
  private dir:string=''
  private base:string=''
  private token:string=''
  configured():boolean {return this.base.length>0 && this.token.length>0}
  address():string {return this.base}

  async init(context:common.UIAbilityContext):Promise<void> {
    this.dir=context.filesDir
    const file=this.dir+'/campus-client.json'
    if (!await fs.access(file)) return
    const local=JSON.parse(await fs.readText(file)) as Access
    this.configure(local.base,local.token)
  }
  configure(base:string,token:string):void {
    const clean=base.trim().replace(/\/+$/,'')
    if (!/^(https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?|http:\/\/(127\.0\.0\.1|localhost)(:[0-9]+)?)(\/[\w./-]+)?$/.test(clean)) {
      throw Error('请使用 HTTPS 地址或本机调试回环地址')
    }
    if (!token.trim()) throw Error('请填写访问令牌')
    this.base=clean
    this.token=token.trim()
  }
  async save(base:string,token:string):Promise<Capabilities> {
    const candidate=new Client()
    const value=token || (base===this.base?this.token:'')
    candidate.configure(base,value)
    const result=await candidate.capabilities()
    const access:Access={base:candidate.base,token:candidate.token}
    const path=this.dir+'/campus-client.json'
    try {
      await writeBytes(path+'.next',JSON.stringify(access))
      await fs.rename(path+'.next',path)
    } catch (_) {
      await fs.unlink(path+'.next').catch(()=>{})
      throw Error('未能保存连接，原设置保持不变')
    }
    this.configure(access.base,access.token)
    return result
  }

  async forgetConnection():Promise<void> {
    const file=this.dir+'/campus-client.json'
    this.base=''
    this.token=''
    if (await fs.access(file)) await fs.unlink(file)
    if (await fs.access(file+'.next'))await fs.unlink(file+'.next')
  }

  async discardUnused(kept:Set<string>,avatar:string):Promise<number> {
    if (!this.dir) throw Error('本地文件目录暂时无法使用')
    if (avatar) kept.add(new fileUri.FileUri(avatar).path)
    let n=0
    for (const name of await fs.listFile(this.dir)) {
      if (!/^source-[0-9a-f-]+\.(png|jpeg|webp)$/i.test(name)) continue
      const path=this.dir+'/'+name
      if (!kept.has(path)) {
        await this.removeImage(path)
        n++
      }
    }
    return n
  }

  async saveImage(uri:string,id:string):Promise<string> {
    const bytes=await readBytes(uri,10*1024*1024)
    const type=mimeOf(bytes).split('/')[1]
    const path=this.dir+'/source-'+id+'.'+type
    await writeBytes(path,bytes)
    return path
  }
  async removeImage(path:string):Promise<void> {
    if (path.startsWith(this.dir+'/source-') && !path.slice(this.dir.length+1).includes('/') && await fs.access(path)) {
      await fs.unlink(path)
    }
  }
  async hash(d:DraftRecord):Promise<string> {
    const md=cryptoFramework.createMd('SHA256')
    const encoder=new util.TextEncoder()
    await md.update({data:encoder.encodeInto(d.text.trim()+'|'+(d.referenceAt ?? '')+'|'+d.images.length)})
    for (const path of d.images) {
      const bytes=await readBytes(path,10*1024*1024)
      await md.update({data:encoder.encodeInto('|'+bytes.byteLength+'|')})
      await md.update({data:new Uint8Array(bytes)})
    }
    const raw=await md.digest()
    return new util.Base64Helper().encodeToStringSync(raw.data)
  }

  private async waitRetry(ms:number,base:string,token:string,cancel?:CancelHandle):Promise<void> {
    if (cancel?.cancelled) throw Error('已取消识别')
    await new Promise<void>((resolve:()=>void)=>{
      let done=false
      let detach:(()=>void)|undefined
      const finish=():void=>{
        if (done) return
        done=true
        clearTimeout(timer)
        detach?.()
        resolve()
      }
      const timer=setTimeout(finish,ms)
      detach=cancel?.onCancel(finish)
    })
    if (cancel?.cancelled) throw Error('已取消识别')
    if(this.base!==base || this.token!==token)throw Error('连接设置已变更，请重新操作')
  }

  private async request<T>(path:string,body:string='',form:http.MultiFormData[]=[],attempt:number=0):Promise<T> {
    if (!this.configured()) throw Error('请在「设置与个人偏好」中连接 AI 服务')
    const base=this.base
    const token=this.token
    const req=http.createHttp()
    const options:http.HttpRequestOptions={
      method:body || form.length ? http.RequestMethod.POST:http.RequestMethod.GET,
      header:{'Content-Type':form.length?'multipart/form-data':'application/json','Authorization':'Bearer '+this.token},
      expectDataType:http.HttpDataType.STRING,usingCache:false,connectTimeout:5000,
      readTimeout:path.startsWith('/schedule')?16000:120000,maxLimit:4*1024*1024
    }
    if (form.length) options.multiFormDataList=form
    else if (body) options.extraData=body
    let response:http.HttpResponse
    try {
      response=await req.request(this.base+path,options)
    } catch (err) {
      throw Error('暂时无法连接计算服务，请检查网络后重试')
    } finally {
      req.destroy()
    }
    if (response.responseCode!==200) {
      const delay=retryDelay(response.responseCode,attempt,response.result as string)
      if(delay>0) {
        await this.waitRetry(delay,base,token)
        return this.request<T>(path,body,form,attempt+1)
      }
      let message='服务返回异常，请重试'
      try {
        const wire=JSON.parse(response.result as string) as WireError
        if (wire.message) message=wire.message.slice(0,180)
      } catch (_) {}
      throw Error(message)
    }
    const result=JSON.parse(response.result as string) as T
    const schema=path==='/capabilities'?'Capabilities':path.startsWith('/schedule/')?'PlanResult':
      path==='/ai/preferences/parse'?'PreferenceResult':path==='/ai/task/breakdown'?'BreakdownResult':'Draft'
    if (!matches(result,schema)) throw Error('服务返回的数据格式有误，原内容已保留')
    return result
  }

  async capabilities():Promise<Capabilities> {return this.request<Capabilities>('/capabilities')}

  private async streamAnalyze(body:string,form:http.MultiFormData[],onStage?: (stage:ImportStage)=>void,cancel?:CancelHandle,attempt:number=0):Promise<Draft> {
    if (cancel?.cancelled) throw Error('已取消识别')
    if (!this.configured()) throw Error('请在「设置与个人偏好」中连接 AI 服务')
    const base=this.base
    const token=this.token
    const req=http.createHttp()
    let destroyed=false
    const cleanup=():void=>{
      if (destroyed) return
      destroyed=true
      req.off('headersReceive')
      req.off('dataReceive')
      req.off('dataEnd')
      try { req.destroy() } catch (_) {}
    }
    const detach=cancel?.onCancel(cleanup)
    const options:http.HttpRequestOptions={
      method:http.RequestMethod.POST,
      header:{
        'Content-Type':form.length?'multipart/form-data':'application/json',
        'Authorization':'Bearer '+this.token,
        'Accept':'application/x-ndjson, application/json'
      },
      expectDataType:http.HttpDataType.ARRAY_BUFFER,usingCache:false,connectTimeout:5000,
      readTimeout:120000,maxLimit:4*1024*1024
    }
    if (form.length) options.multiFormDataList=form
    else if (body) options.extraData=body
    const parser=new ImportStreamParser(onStage,4*1024*1024)
    const decoder=util.TextDecoder.create('utf-8')
    let isNdjson=false
    let totalBytes=0
    let buffered=''
    let rawError=''
    let streamError:Error|undefined
    req.on('headersReceive',(headers:Object)=>{
      if (cancel?.cancelled) return
      const entries=Object.entries(headers as Record<string,Object>)
      for (const pair of entries) {
        if (pair[0].toLowerCase()==='content-type' && String(pair[1]).toLowerCase().includes('application/x-ndjson')) {
          isNdjson=true
        }
      }
    })
    req.on('dataReceive',(chunk:ArrayBuffer)=>{
      if (streamError || cancel?.cancelled) return
      totalBytes+=chunk.byteLength
      if (totalBytes>4*1024*1024) {
        streamError=Error('服务返回的数据过大，请分批导入')
        return
      }
      const text=decoder.decodeToString(new Uint8Array(chunk),{stream:true})
      if (rawError.length<8192) rawError+=text.slice(0,8192-rawError.length)
      if (!isNdjson) {
        buffered+=text
        return
      }
      try {
        parser.push(text)
      } catch (e) {
        streamError=e as Error
      }
    })
    let code=0
    try {
      if (cancel?.cancelled) throw Error('已取消识别')
      code=await req.requestInStream(this.base+'/ai/import/analyze',options)
    } catch (_) {
      if (cancel?.cancelled) throw Error('已取消识别')
      throw Error('暂时无法连接计算服务，请检查网络后重试')
    } finally {
      detach?.()
      cleanup()
    }
    if (cancel?.cancelled) throw Error('已取消识别')
    const tail=decoder.decodeToString(new Uint8Array(0),{stream:false})
    if (rawError.length<8192) rawError+=tail.slice(0,8192-rawError.length)
    if (code!==200) {
      const delay=retryDelay(code,attempt,rawError,isNdjson && totalBytes>0)
      if(delay>0) {
        await this.waitRetry(delay,base,token,cancel)
        return this.streamAnalyze(body,form,onStage,cancel,attempt+1)
      }
      let message='服务返回异常，请重试'
      try {
        const wire=JSON.parse(rawError) as WireError
        if (wire.message) message=wire.message.slice(0,180)
      } catch (_) {}
      throw Error(message)
    }
    if (streamError) throw streamError
    if (!isNdjson) {
      parser.push(buffered+tail)
    } else if (tail) {
      parser.push(tail)
    }
    return parser.finish()
  }

  async analyze(d:DraftRecord,s:Snapshot,requestId:string,onStage?:(stage:ImportStage)=>void,cancel?:CancelHandle):Promise<Draft> {
    if (cancel?.cancelled) throw Error('已取消识别')
    if (!d.images.length) {
      const payload:TextInput={requestId:requestId,text:d.text,referenceAt:d.referenceAt?iso(d.referenceAt):null,snapshot:s}
      return this.streamAnalyze(JSON.stringify(payload),[],onStage,cancel)
    }
    const form:http.MultiFormData[]=[
      {name:'requestId',contentType:'text/plain',data:requestId},
      {name:'snapshot',contentType:'application/json',data:JSON.stringify(s)},
      {name:'text',contentType:'text/plain',data:d.text}
    ]
    if (d.referenceAt) form.push({name:'referenceAt',contentType:'text/plain',data:iso(d.referenceAt)})
    for (const path of d.images) {
      if (cancel?.cancelled) throw Error('已取消识别')
      const data=await readBytes(path,10*1024*1024)
      const type=mimeOf(data)
      form.push({name:'images',contentType:type,remoteFileName:'image-'+form.length+'.'+type.split('/')[1],data:data})
    }
    return this.streamAnalyze('',form,onStage,cancel)
  }
  async breakdown(i:Item,p:Preferences,requestId:string):Promise<BreakdownResult> {
    const item=copy(i)
    item.location=null
    item.relatedCourseId=null
    const payload:BreakdownRequest={requestId:requestId,item,preferences:p}
    return this.request<BreakdownResult>('/ai/task/breakdown',JSON.stringify(payload))
  }
  async refine(d:Draft,s:Snapshot,instruction:string,requestId:string):Promise<Draft> {
    const payload:RefineRequest={requestId:requestId,snapshot:s,draft:d,instruction:instruction}
    return this.request<Draft>('/ai/draft/refine',JSON.stringify(payload))
  }
  async plan(payload:PlanRequest,automatic:boolean=false):Promise<PlanResult> {
    const calc=copy(payload)
    // Keep personal text out of scheduling. The server reduces this further to anonymous workload aggregates for replan advice.
    calc.snapshot.pendingCalendars=undefined
    for(const item of calc.snapshot.items) {
      item.pendingCourses=undefined
      if(item.pendingTime)item.pendingTime={localDate:null,startMinute:null,endMinute:null,minutes:null,relativeDay:null}
      item.title=item.id
      item.location=null
      item.description=''
    }
    for(const step of calc.snapshot.steps) {
      step.title=step.id
      step.description=''
    }
    for(const rule of calc.snapshot.courseRules) {rule.teacher=null;rule.location=null}
    for(const change of calc.snapshot.courseExceptions) change.location=null
    for(const term of calc.snapshot.semesters) term.name=term.id
    for(const rule of calc.snapshot.preferences.rules) rule.reason=''
    return this.request<PlanResult>(automatic?'/schedule/replan':'/schedule/plan',JSON.stringify(calc))
  }
  async parse(text:string,p:Preferences,requestId:string,conversation:ChatTurn[]=[]):Promise<PreferenceResult> {
    const payload:PreferenceRequest={requestId:requestId,current:p,text:text,conversation:conversation,referenceAt:new Date().toISOString()}
    return this.request<PreferenceResult>('/ai/preferences/parse',JSON.stringify(payload))
  }
}
