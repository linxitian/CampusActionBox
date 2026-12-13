import { relationalStore as rdb } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { openDatabase } from '../data/Database'
import { ArkDriver } from '../data/ArkDriver'
import { Repository } from '../data/Repository'
import { State, Action, newBlock, newItem } from '../domain/State'
import { finish } from '../domain/Lifecycle'

function action(id: string, version: number, type: string, now: number): Action {
  return {id:id,type:type,at:now,base:version,actor:'USER',reason:'ITEM_CHANGED',description:type,target:'test'}
}

@Entry
@ComponentV2
struct Index {
  @Local result: string = '正在检查独立测试库'

  aboutToAppear(): void {
    this.check()
  }

  async check(): Promise<void> {
    const context = this.getUIContext().getHostContext() as common.Context
    const now = Date.now()
    const name = 'Probe' + now + '.db'
    let phase = 'open'
    try {
      const db = await openDatabase(context, name)
      const repo = new Repository(new ArkDriver(db), (state: State) => {})
      await repo.start(now)
      phase = 'create'
      await repo.command(action('create',0,'ADD',now), (state: State) => {
        const item = newItem('test','合成会议','FIXED',state.schedule.preferences)
        state.schedule.items.push(item)
        state.schedule.blocks.push(newBlock('slot',item,now+7200000,now+10800000))
      })
      const due = repo.state.reminders.length
      phase = 'finish'
      const done = action('check',1,'FINISH',now)
      await repo.command(done, (state: State,a: Action) => finish(state,a,'test',null))
      const repeat = await repo.command(done, (state: State,a: Action) => finish(state,a,'test',null))
      phase = 'reopen'
      await db.close()
      const db2 = await openDatabase(context, name)
      const after = new Repository(new ArkDriver(db2), (state: State) => {})
      await after.start(now+1)
      const count = after.state.completions.length
      const cancelled = after.state.reminders[0].desired
      phase = 'undo'
      await after.undo(action('undo',2,'UNDO',now+2),'check')
      const jobs = await after.claim('REMINDER',now+5)
      await after.settle(jobs,'',now+6)
      const status = after.state.schedule.items[0].status
      const v = after.state.schedule.revision
      if (repeat || due!==1 || count!==1 || cancelled!=='CANCELLED' || jobs.length!==3 || status!=='PENDING' ||
        v!==3 || after.state.reminders[0].desired!=='SCHEDULED' || !after.state.completions[0].revokedAt) {
        throw Error('invariants not met')
      }
      await db2.close()
      this.result = 'PASS migration, finish, idempotency, reminders, reopen, undo, outbox v' + v
    } catch (e) {
      this.result = 'FAIL ' + phase + ' ' + JSON.stringify(e) + ' ' + (e as Error).message
    } finally {
      hilog.info(0x0123, 'CampusProbe','%{public}s',this.result)
      await rdb.deleteRdbStore(context,name)
    }
  }

  build() {
    Column() {
      Text(this.result).fontSize(17).padding(30)
    }.width('100%').height('100%').justifyContent(FlexAlign.Center)
  }
}
