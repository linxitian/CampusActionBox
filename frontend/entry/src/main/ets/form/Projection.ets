import { formBindingData, formProvider } from '@kit.FormKit'
import { State } from '../domain/State'
import { title, dateTime, locationOf, tasks } from '../domain/Views'
import { calendar, ms, DAY } from '../domain/Time'

export interface CardData {
  heading:string
  actionTitle:string
  timeLabel:string
  room:string
  itemId:string
}

export function nextAction(s:State,now:number):CardData {
  const rows=calendar(s.schedule,now,now+30*DAY).filter(b=>b.status==='ACTIVE')
  const first=rows[0]
  const due=tasks(s.schedule,now).filter(v=>v.item.deadlineAt && ms(v.item.deadlineAt)>=now)
    .sort((a,b)=>ms(a.item.deadlineAt!)-ms(b.item.deadlineAt!))[0]?.item
  const zone=s.schedule.preferences.timezone
  if (due && due.deadlineAt && (!first || ms(due.deadlineAt)<ms(first.startAt))) {
    return {heading:'即将截止',actionTitle:due.title,timeLabel:dateTime(ms(due.deadlineAt),zone),room:due.location ?? '',itemId:due.id}
  }
  if (first) {
    return {heading:ms(first.startAt)<=now?'进行中':'接下来',actionTitle:title(s.schedule,first),
      timeLabel:dateTime(ms(first.startAt),zone),room:locationOf(s.schedule,first),itemId:first.itemId}
  }
  const item=tasks(s.schedule,now)[0]?.item
  return {heading:'校园行动箱',actionTitle:item?.title ?? '暂无安排',timeLabel:item?'待安排':'查看今日',
    room:'',itemId:item?.id ?? ''}
}

export async function refreshCards(s:State):Promise<void> {
  const forms=await formProvider.getPublishedRunningFormInfos()
  if(!forms.length)return
  const data=formBindingData.createFormBindingData(nextAction(s,Date.now()))
  for(const f of forms) if(f.formName==='NextAction') await formProvider.updateForm(f.formId,data)
}
