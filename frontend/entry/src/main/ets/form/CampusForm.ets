import { FormExtensionAbility, formBindingData, formInfo, formProvider } from '@kit.FormKit'
import { systemDateTime } from '@kit.BasicServicesKit'
import { configureZone } from '../domain/Time'
import { FILES } from '../domain/Migrations'
import { Want } from '@kit.AbilityKit'
import { relationalStore as rdb } from '@kit.ArkData'
import { ArkDriver } from '../data/ArkDriver'
import { loadState } from '../data/Storage'
import { nextAction } from './Projection'
import { hilog } from '@kit.PerformanceAnalysisKit'

export default class CampusForm extends FormExtensionAbility {
  onAddForm(want:Want):formBindingData.FormBindingData {
    const id=String(want.parameters?.[formInfo.FormParam.IDENTITY_KEY] ?? '')
    if(id)this.refresh(id)
    return formBindingData.createFormBindingData()
  }

  onUpdateForm(id:string):void {this.refresh(id)}

  async refresh(id:string):Promise<void> {
    try {
      // The extension reads a committed projection only. The main ability owns schema migration.
      const db=await rdb.getRdbStore(this.context,{name:'CampusActionBox.db',securityLevel:rdb.SecurityLevel.S3,
        encrypt:true,allowRebuild:false})
      try {
        if (db.version!==FILES.length) return
        configureZone(systemDateTime.getTimezoneSync())
        const state=await loadState(new ArkDriver(db),Date.now())
        await formProvider.updateForm(id,formBindingData.createFormBindingData(nextAction(state,Date.now())))
      } finally {await db.close()}
    } catch (_) {
      hilog.warn(0x123,'Campus','Card refresh deferred')
    }
  }
}
