/** In-memory store with the same semantics as PgStore; used by tests. */
import { randomUUID } from 'node:crypto'
import type { Receipt } from '@inktrace/document-core'
import type { Actor, ActorView, DocRow, DocState, Session, Store, StoredReceipt, Task, UpdateRow, User } from './types'

const now = () => new Date().toISOString()

export class MemoryStore implements Store {
  users = new Map<string, User>()
  docs = new Map<string, DocRow>()
  updates = new Map<string, UpdateRow[]>()
  snapshots = new Map<string, { seq: number; state: Uint8Array }>()
  actors = new Map<number, Actor>()
  sessions = new Map<string, Session>()
  tasks = new Map<string, Task>()
  receipts = new Map<string, StoredReceipt>()

  async init() {}
  async close() {}

  async upsertUser(name: string) {
    for (const u of this.users.values()) if (u.name === name) return u
    const u = { id: randomUUID(), name }
    this.users.set(u.id, u)
    return u
  }
  async getUser(id: string) {
    return this.users.get(id) ?? null
  }

  async createDoc(d: { id: string; title: string; created_by: string | null }) {
    const row = { ...d, created_at: now() }
    this.docs.set(d.id, row)
    return row
  }
  async getDoc(id: string) {
    return this.docs.get(id) ?? null
  }
  async listDocs() {
    return [...this.docs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
  }

  async loadDocState(docId: string): Promise<DocState> {
    const snap = this.snapshots.get(docId) ?? null
    const all = this.updates.get(docId) ?? []
    const after = all.filter((u) => u.seq > (snap?.seq ?? 0))
    return {
      snapshot: snap?.state ?? null,
      snapshotSeq: snap?.seq ?? 0,
      updates: after,
      lastSeq: all.length ? all[all.length - 1].seq : snap?.seq ?? 0,
    }
  }
  async appendUpdate(docId: string, row: UpdateRow) {
    let list = this.updates.get(docId)
    if (!list) this.updates.set(docId, (list = []))
    list.push(row)
  }
  async updatesByActor(docId: string, actor: number) {
    return (this.updates.get(docId) ?? []).filter((u) => u.actor === actor).map((u) => u.update)
  }
  async updatesByOp(opId: string) {
    const out: Uint8Array[] = []
    for (const list of this.updates.values()) for (const u of list) if (u.op_id === opId) out.push(u.update)
    return out
  }
  async saveSnapshot(docId: string, seq: number, state: Uint8Array) {
    this.snapshots.set(docId, { seq, state })
  }

  async createActor(a: Actor) {
    if (this.actors.has(a.client_id)) return false
    this.actors.set(a.client_id, a)
    return true
  }
  async listActors(docId: string): Promise<ActorView[]> {
    return [...this.actors.values()]
      .filter((a) => a.doc_id === docId)
      .map((a) => ({
        ...a,
        user_name: a.user_id ? this.users.get(a.user_id)?.name ?? null : null,
        task_title: a.task_id ? this.tasks.get(a.task_id)?.title ?? null : null,
      }))
  }

  async createSession(s: Session) {
    this.sessions.set(s.id, s)
  }
  async getSession(id: string) {
    return this.sessions.get(id) ?? null
  }

  async createTask(t: Parameters<Store['createTask']>[0]) {
    const row: Task = { ...t, progress: {}, report: null, revert_report: null, reverted_at: null, created_at: now(), updated_at: now() }
    this.tasks.set(t.id, row)
    return { ...row }
  }
  async getTask(id: string) {
    const t = this.tasks.get(id)
    return t ? { ...t } : null
  }
  async listTasks(docId: string) {
    return [...this.tasks.values()].filter((t) => t.doc_id === docId).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((t) => ({ ...t }))
  }
  async claimTask() {
    const running = new Set([...this.tasks.values()].filter((t) => t.status === 'running').map((t) => t.doc_id))
    const next = [...this.tasks.values()]
      .filter((t) => t.status === 'queued' && !running.has(t.doc_id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
    if (!next) return null
    next.status = 'running'
    next.updated_at = now()
    return { ...next }
  }
  async updateTask(id: string, patch: Parameters<Store['updateTask']>[1]) {
    const t = this.tasks.get(id)
    if (!t) return null
    Object.assign(t, patch, { updated_at: now() })
    return { ...t }
  }

  async getReceipt(opId: string) {
    return this.receipts.get(opId) ?? null
  }
  async saveReceipt(r: Receipt) {
    if (!this.receipts.has(r.op_id)) this.receipts.set(r.op_id, { ...r, reverted_at: null })
  }
  async listReceipts(docId: string, taskId?: string) {
    return [...this.receipts.values()].filter((r) => r.doc_id === docId && (!taskId || r.task_id === taskId))
  }
  async markReceiptReverted(opId: string) {
    const r = this.receipts.get(opId)
    if (r) r.reverted_at = now()
  }
}
