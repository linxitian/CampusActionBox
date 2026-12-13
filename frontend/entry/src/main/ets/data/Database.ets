import { relationalStore as rdb } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { util } from '@kit.ArkTS'

import { FILES } from '../domain/Migrations'

export async function scalar(tx: rdb.RdbStore, sql: string, params: rdb.ValueType[] = []): Promise<string> {
  const rows = await tx.querySql(sql, params)
  try {
    return rows.goToFirstRow() ? rows.getString(0) : ''
  } finally {
    rows.close()
  }
}

export async function atomic<T>(db: rdb.RdbStore, work: (tx: rdb.RdbStore) => Promise<T>): Promise<T> {
  // Use the store writer. On API 26, createTransaction() opens a different
  // connection with FK checks off. querySql() sees the committed snapshot.
  // Complete all reads before writes, then publish only after commit.
  const tx = db
  await db.executeSql('PRAGMA foreign_keys=ON')
  db.beginTransaction()
  try {
    if (Number(await tx.execute('PRAGMA foreign_keys')) !== 1) {
      throw new Error('无法启用数据关联保护')
    }
    const result = await work(tx)
    tx.commit()
    return result
  } catch (error) {
    tx.rollBack()
    throw error as Error
  }
}

export async function openDatabase(context: common.Context, name: string = 'CampusActionBox.db'): Promise<rdb.RdbStore> {
  const db = await rdb.getRdbStore(context, {
    name: name, securityLevel: rdb.SecurityLevel.S3, encrypt: true, allowRebuild: false
  })
  await db.executeSql('PRAGMA foreign_keys=ON')
  for (let i = db.version; i < FILES.length; i++) {
    const bytes = await context.resourceManager.getRawFileContent(FILES[i])
    const source = util.TextDecoder.create('utf-8').decodeToString(bytes)
    const sql = source.replace(/^--.*$/gm, '').split(';').map((s: string) => s.trim())
    await atomic<void>(db, async (tx: rdb.RdbStore) => {
      for (const statement of sql) {
        if (!statement || /^(PRAGMA foreign_keys|BEGIN |COMMIT)/i.test(statement)) {
          continue
        }
        await tx.executeSql(statement)
      }
    })
  }
  if (db.version !== FILES.length) {
    throw new Error('数据库版本与应用不匹配')
  }
  if (await scalar(db, 'PRAGMA foreign_key_check')) {
    throw new Error('数据关联校验失败，已保留原数据库')
  }
  return db
}
