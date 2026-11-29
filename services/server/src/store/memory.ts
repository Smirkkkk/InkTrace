/** In-memory store with the same semantics as PgStore; used by tests. */
import { randomUUID } from 'node:crypto'
import type { Receipt } from '@inktrace/document-core'
import type {
  ActorRow,
  ActorView,
  DocumentRow,
  HistoryItem,
  LoadedDoc,
  ProjectListItem,
  ProjectRow,
  SessionRow,
  Store,
  StoredReceipt,
  ChatMessage,
  SignatureRow,
  Task,
  UpdateRow,
  User,
} from './types'

const now = () => new Date().toISOString()

export class MemoryStore implements Store {
  users = new Map<string, User>()
  projects = new Map<string, ProjectRow>()
  documents = new Map<string, DocumentRow>()
  sessions = new Map<string, SessionRow>()
  actors = new Map<string, ActorRow>() // `${doc}:${client}`
  updates = new Map<string, Array<UpdateRow & { at: string }>>()
  snapshots = new Map<string, { seq: number; state: Uint8Array }>()
  tasks = new Map<string, Task>()
  receipts = new Map<string, StoredReceipt>()
  chat: ChatMessage[] = []
  signatures: SignatureRow[] = []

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

  async createProject(p: { id: string; title: string; owner_id: string | null }) {
    const row = { ...p, created_at: now(), updated_at: now() }
    this.projects.set(p.id, row)
    return { ...row }
  }
  async getProject(id: string) {
    const p = this.projects.get(id)
    return p ? { ...p } : null
  }
  async listProjects(): Promise<ProjectListItem[]> {
    return [...this.projects.values()]
      .map((p) => {
        const docs = [...this.documents.values()].filter((d) => d.project_id === p.id).sort((a, b) => a.created_at.localeCompare(b.created_at))
        return { ...p, owner_name: p.owner_id ? this.users.get(p.owner_id)?.name ?? null : null, documents: docs.length, main_doc_id: docs[0]?.id ?? null }
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }
  async touchProject(id: string) {
    const p = this.projects.get(id)
    if (p) p.updated_at = now()
  }

  async createDocument(d: Omit<DocumentRow, 'created_at' | 'updated_at'>) {
    const row = { ...d, created_at: now(), updated_at: now() }
    this.documents.set(d.id, row)
    return { ...row }
  }
  async getDocument(id: string) {
    const d = this.documents.get(id)
    return d ? { ...d } : null
  }
  async listDocuments(projectId: string) {
    return [...this.documents.values()].filter((d) => d.project_id === projectId).sort((a, b) => a.created_at.localeCompare(b.created_at))
  }
  async setDocumentState(id: string, state: DocumentRow['state']) {
    const d = this.documents.get(id)
    if (d) Object.assign(d, { state, updated_at: now() })
  }

  async createSession(s: Omit<SessionRow, 'created_at' | 'revoked_at'>) {
    const row = { ...s, revoked_at: null, created_at: now() }
    this.sessions.set(s.id, row)
    return { ...row }
  }
  async getSession(id: string) {
    const s = this.sessions.get(id)
    return s ? { ...s } : null
  }
  async listSessions(docId: string) {
    return [...this.sessions.values()].filter((s) => s.doc_id === docId).map((s) => ({ ...s }))
  }
  async revokeSessions(ids: string[]) {
    for (const id of ids) {
      const s = this.sessions.get(id)
      if (s && !s.revoked_at) s.revoked_at = now()
    }
  }

  async bindActor(a: ActorRow) {
    const key = `${a.doc_id}:${a.client_id}`
    if (this.actors.has(key)) return false
    this.actors.set(key, { ...a })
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

  async loadDoc(docId: string): Promise<LoadedDoc> {
    const snap = this.snapshots.get(docId) ?? null
    const all = this.updates.get(docId) ?? []
    return {
      snapshot: snap?.state ?? null,
      snapshotSeq: snap?.seq ?? 0,
      updates: all.filter((u) => u.seq > (snap?.seq ?? 0)),
      lastSeq: all.length ? all[all.length - 1].seq : snap?.seq ?? 0,
    }
  }
  async appendUpdate(docId: string, row: UpdateRow) {
    let list = this.updates.get(docId)
    if (!list) this.updates.set(docId, (list = []))
    list.push({ ...row, at: now() })
  }
  async updatesBySessions(docId: string, sessionIds: string[]) {
    const set = new Set(sessionIds)
    return (this.updates.get(docId) ?? []).filter((u) => u.session_id && set.has(u.session_id)).map((u) => u.update)
  }
  async saveSnapshot(docId: string, seq: number, state: Uint8Array) {
    this.snapshots.set(docId, { seq, state })
  }
  async history(docId: string, limit = 200): Promise<HistoryItem[]> {
    const groups = new Map<string, HistoryItem>()
    for (const u of this.updates.get(docId) ?? []) {
      const key = u.session_id ?? 'maintenance'
      const s = u.session_id ? this.sessions.get(u.session_id) : null
      let g = groups.get(key)
      if (!g) {
        g = {
          session_id: u.session_id,
          kind: s?.kind ?? 'maintenance',
          user_name: s?.user_id ? this.users.get(s.user_id)?.name ?? null : null,
          task_id: s?.task_id ?? null,
          task_title: s?.task_id ? this.tasks.get(s.task_id)?.title ?? null : null,
          op_id: s?.op_id ?? null,
          first_seq: u.seq,
          last_seq: u.seq,
          updates: 0,
          first_at: u.at,
          last_at: u.at,
        }
        groups.set(key, g)
      }
      g.updates++
      g.last_seq = u.seq
      g.last_at = u.at
    }
    return [...groups.values()].sort((a, b) => b.last_seq - a.last_seq).slice(0, limit)
  }

  async createTask(t: Pick<Task, 'id' | 'doc_id' | 'kind' | 'title' | 'params' | 'status' | 'epoch' | 'created_by'>) {
    const row: Task = { ...t, progress: {}, report: null, revert_report: null, reverted_at: null, created_at: now(), updated_at: now() }
    this.tasks.set(t.id, row)
    return { ...row }
  }
  async getTask(id: string) {
    const t = this.tasks.get(id)
    return t ? { ...t } : null
  }
  async listTasks(docId: string) {
    return [...this.tasks.values()]
      .filter((t) => t.doc_id === docId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((t) => ({ ...t }))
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
    const r = this.receipts.get(opId)
    return r ? { ...r } : null
  }
  async saveReceipt(r: Receipt) {
    if (!this.receipts.has(r.op_id)) this.receipts.set(r.op_id, { ...r, reverted_at: null })
  }
  async listReceipts(docId: string, taskId?: string) {
    return [...this.receipts.values()].filter((r) => r.doc_id === docId && (!taskId || r.task_id === taskId)).map((r) => ({ ...r }))
  }
  async markReceiptReverted(opId: string) {
    const r = this.receipts.get(opId)
    if (r) r.reverted_at = now()
  }

  async addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'role' | 'user_id' | 'text' | 'task_id'>) {
    const row: ChatMessage = { ...m, user_name: m.user_id ? (this.users.get(m.user_id)?.name ?? null) : null, created_at: now() }
    this.chat.push(row)
    return { ...row }
  }
  async addSignature(s: Omit<SignatureRow, 'user_name' | 'created_at' | 'removed_at'>) {
    const row: SignatureRow = { ...s, user_name: this.users.get(s.user_id)?.name ?? null, created_at: now(), removed_at: null }
    this.signatures.push(row)
    return { ...row }
  }
  async listSignatures(docId: string) {
    return this.signatures.filter((s) => s.doc_id === docId).map((s) => ({ ...s }))
  }
  async markSignatureRemoved(id: string) {
    const s = this.signatures.find((x) => x.id === id)
    if (s) s.removed_at = now()
  }
  async listChat(docId: string, limit = 200) {
    return this.chat.filter((m) => m.doc_id === docId).slice(-limit).map((m) => ({ ...m }))
  }
}
