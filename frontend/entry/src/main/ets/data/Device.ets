import { common } from '@kit.AbilityKit'
import { notificationManager } from '@kit.NotificationKit'
import { reminderAgentManager as agent } from '@kit.BackgroundTasksKit'
import { taskpool } from '@kit.ArkTS'
import { offline } from '../domain/Planner'
import { PlanRequest, PlanResult } from '../domain/Contracts'
import { Scheduled, ReminderPort, synchronize, applyAcknowledgements } from '../domain/Reconcile'
import { Reminder, copy } from '../domain/State'
import { dateKey, minuteOf } from '../domain/Time'
import { Repository } from './Repository'
import { systemDateTime } from '@kit.BasicServicesKit'

@Concurrent
function solveLocal(data:string):string {
  return JSON.stringify(offline(JSON.parse(data) as PlanRequest))
}

export async function devicePlan(req:PlanRequest):Promise<PlanResult> {
  const raw=await taskpool.execute(solveLocal,JSON.stringify(req)) as string
  return JSON.parse(raw) as PlanResult
}

export class DeviceReminders implements ReminderPort {
  private retryAt:number=0
  private context:common.UIAbilityContext
  constructor(context:common.UIAbilityContext) {this.context=context}

  async enabled():Promise<boolean> {
    return await notificationManager.isNotificationEnabled()
  }

  async requestPermission():Promise<void> {
    this.retryAt=0
    if (!await this.enabled()) await notificationManager.requestEnableNotification(this.context)
  }

  async active():Promise<Scheduled[]> {
    const items=await agent.getAllValidReminders()
    const out:Scheduled[]=[]
    for(const item of items) {
      const r=item.reminderReq
      if (r.notificationId!==undefined && (r.groupId==='campus' || r.wantAgent?.pkgName===this.context.abilityInfo.bundleName)) {
        out.push({handle:item.reminderId,tag:r.notificationId})
      }
    }
    return out
  }

  async add(r:Reminder,tag:number):Promise<number> {
    const tz=systemDateTime.getTimezoneSync()
    const ymd=dateKey(r.at,tz).split('-')
    const minutes=minuteOf(r.at,tz)
    const params:Record<string,Object>={'campusItemId':r.itemId,'campusReminder':r.key}
    const request:agent.ReminderRequestCalendar={
      reminderType:agent.ReminderType.REMINDER_TYPE_CALENDAR,
      title:r.title.slice(0,60),content:r.message.slice(0,100),groupId:'campus',notificationId:tag,
      dateTime:{year:Number(ymd[0]),month:Number(ymd[1]),day:Number(ymd[2]),hour:Math.floor(minutes/60),
        minute:minutes%60,second:Math.floor(r.at/1000)%60},
      wantAgent:{pkgName:this.context.abilityInfo.bundleName,abilityName:'EntryAbility',parameters:params},
      ringDuration:0,snoozeTimes:0,tapDismissed:true
    }
    if (Date.now()<this.retryAt) throw Error('系统提醒服务暂不可用')
    try {
      return await agent.publishReminder(request)
    } catch (e) {
      this.retryAt=Date.now()+15*60000
      throw e as Error
    }
  }

  async remove(handle:number):Promise<void> {await agent.cancelReminder(handle)}

  async reconcile(repo:Repository):Promise<number> {
    const changes=await synchronize(copy(repo.state.reminders),this,Date.now())
    await repo.refreshReminders(Date.now(),(rows:Reminder[])=>applyAcknowledgements(rows,changes))
    if (changes.some(v=>v.actual==='FAILED')) throw Error('部分系统提醒未能登记，已保留应用内提醒')
    return changes.filter(v=>v.actual==='SCHEDULED').length
  }
}
