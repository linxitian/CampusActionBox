import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { Repository } from '../../frontend/entry/src/main/ets/data/Repository.ts'

export class DB {
  constructor(file=':memory:') {
    this.db = new DatabaseSync(file)
    const folder=new URL('../../frontend/database/',import.meta.url)
    this.db.exec('PRAGMA foreign_keys=ON')
    const v=this.db.prepare('PRAGMA user_version').get().user_version
    for (const f of readdirSync(folder).filter(n=>n.endsWith('.sql')).sort().slice(v)) {
      this.db.exec(readFileSync(new URL(f,folder),'utf8'))
    }
  }
  async rows(sql,args=[]) { return this.db.prepare(sql).all(...args) }
  async run(sql,args=[]) {
    if (this.fail && sql.includes(this.fail)) throw Error('injected fault')
    this.db.prepare(sql).run(...args)
  }
  async transact(work) {
    this.db.exec('BEGIN IMMEDIATE')
    try { await work(this); this.db.exec('COMMIT') }
    catch(e) { this.db.exec('ROLLBACK'); throw e }
  }
}

export const now=Date.parse('2026-11-30T08:00:00+08:00')
export const action=(id,base=0,type='ADD',at=now)=>({id,type,at,base,actor:'USER',reason:'ITEM_CHANGED',description:type,target:''})
export async function start(db=new DB(),repair) {
  const repo=new Repository(db,()=>{},repair)
  await repo.start(now)
  return repo
}
