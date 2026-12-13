import { picker } from '@kit.CoreFileKit'
import { common } from '@kit.AbilityKit'
import { taskpool, util } from '@kit.ArkTS'
import { State } from '../domain/State'
import { unpack, pack, MAX_BACKUP } from '../domain/Backup'
import { dateKey } from '../domain/Time'
import { readBytes, writeBytes } from './Client'

@Concurrent
function inspectBackup(raw:string,now:number,zone:string):string {
  const data=unpack(raw,now,zone)
  return '文件含 '+data.schedule.items.length+' 个事项、'+data.schedule.semesters.length+' 个学期和 '+
    data.completions.filter(e=>!e.stepId).length+' 条完成记录。'
}

export class SelectedBackup {
  raw:string=''
  description:string=''
}

export async function chooseBackup(context:common.UIAbilityContext,zone:string):Promise<SelectedBackup|undefined> {
  const option=new picker.DocumentSelectOptions()
  option.maxSelectNumber=1
  option.fileSuffixFilters=['.json']
  const uris=await new picker.DocumentViewPicker(context).select(option)
  if (!uris.length) return undefined
  const data=await readBytes(uris[0],MAX_BACKUP)
  const input=new SelectedBackup()
  input.raw=util.TextDecoder.create('utf-8',{fatal:true}).decodeToString(new Uint8Array(data))
  input.description=await taskpool.execute(inspectBackup,input.raw,Date.now(),zone) as string
  return input
}

export async function exportBackup(context:common.UIAbilityContext,data:State):Promise<boolean> {
  const now=Date.now()
  const raw=pack(data,now)
  if (new util.TextEncoder().encodeInto(raw).byteLength>MAX_BACKUP) throw Error('备份超过 16 MB，未写入')
  const option=new picker.DocumentSaveOptions()
  option.newFileNames=['CampusActionBox-'+dateKey(now,data.schedule.preferences.timezone)+'-'+now+'.json']
  const uris=await new picker.DocumentViewPicker(context).save(option)
  if (!uris.length) return false
  await writeBytes(uris[0],raw)
  return true
}
