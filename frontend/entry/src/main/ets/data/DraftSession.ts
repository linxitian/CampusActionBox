import type { DraftRecord } from '../domain/State'
import { copy } from '../domain/State'
import { fingerprint, nonempty } from '../domain/SavedDrafts'
import { requireRule } from '../domain/Rules'
import type { Repository } from './Repository'

// Writes share a queue even when a different draft is opened while the DB is busy.
// Only the write's version and timestamp are merged back into the current input.
export class DraftSession {
  private stored = ''
  private queue: Promise<void> = Promise.resolve()
  private timer = -1
  private current: () => DraftRecord
  private publish: (value: DraftRecord) => void
  private refresh: (list: DraftRecord[]) => void

  constructor(
    current: () => DraftRecord,
    publish: (value: DraftRecord) => void,
    refresh: (list: DraftRecord[]) => void
  ) {
    this.current = current
    this.publish = publish
    this.refresh = refresh
  }

  reset(record?: DraftRecord): void {
    clearTimeout(this.timer)
    this.stored = record ? fingerprint(record) : ''
  }

  schedule(save: () => Promise<void>, failed: (error: Error) => void): void {
    const id = this.current().id
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      save().catch((error: Error) => {
        if (id === this.current().id) failed(error)
      })
    }, 320)
  }

  save(repo: Repository, explicit = false): Promise<void> {
    clearTimeout(this.timer)
    const id = this.current().id
    const run = this.queue.then(() => this.write(repo, id, explicit))
    // Keep the queue usable after a failure. The caller still receives the original rejection.
    this.queue = run.then(
      () => {},
      () => {}
    )
    return run
  }

  private async write(repo: Repository, id: string, explicit: boolean): Promise<void> {
    const current = this.current()
    if (id !== current.id || (!nonempty(current) && !current.version)) return
    const signature = fingerprint(current)
    if (signature === this.stored && !(explicit && !current.version)) return
    const saved = copy(current)
    saved.version++
    saved.updatedAt = Date.now()
    await repo.saveDraft(saved, current.version)
    const latest = this.current()
    if (latest.id === id) {
      this.stored = signature
      this.publish({ ...latest, version: saved.version, updatedAt: saved.updatedAt })
    }
    this.refresh(await repo.drafts())
  }

  async stash(repo: Repository): Promise<void> {
    await this.save(repo, true)
    const found = await repo.getDraft(this.current().id)
    requireRule(found && fingerprint(found) === fingerprint(this.current()), '草稿未完整保存，请重试')
  }

  async discard(repo: Repository, id: string): Promise<DraftRecord | undefined> {
    clearTimeout(this.timer)
    const active = this.current().id === id
    if (active) await this.queue
    else await this.save(repo)
    // A rejected edit (for example an oversized draft) must still be discardable.
    // Keep the expected version of the open draft to reject stale cancellations.
    const row = active && this.current().id === id ? copy(this.current()) : await repo.getDraft(id)
    if (!row) return undefined
    if (!row.version) return row
    const previous = row.version
    row.status = 'CANCELLED'
    row.updatedAt = Date.now()
    row.version++
    await repo.saveDraft(row, previous)
    this.refresh(await repo.drafts())
    return row
  }
}
