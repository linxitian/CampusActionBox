import { relationalStore as rdb } from '@kit.ArkData'
import { atomic } from './Database'
import { Driver, Row, Value, Connection } from './Storage'

export class ArkDriver implements Driver {
  private db: rdb.RdbStore
  constructor(db: rdb.RdbStore) {
    this.db = db
  }

  async rows(sql: string, args: Value[] = []): Promise<Row[]> {
    const rs = await this.db.querySql(sql, args)
    const result: Row[] = []
    try {
      const keys = rs.columnNames
      while (rs.goToNextRow()) {
        const row: Row = {}
        for (let i = 0; i < keys.length; i++) {
          row[keys[i]] = rs.isColumnNull(i) ? null : rs.getValue(i) as Value
        }
        result.push(row)
      }
    } finally {
      rs.close()
    }
    return result
  }

  async run(sql: string, args: Value[] = []): Promise<void> {
    await this.db.executeSql(sql, args)
  }

  async transact(work: (tx: Connection) => Promise<void>): Promise<void> {
    await atomic<void>(this.db, async (db: rdb.RdbStore) => {
      await work(this)
    })
  }
}
