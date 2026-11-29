/** In-memory store with the same semantics as PgStore; used by tests. */
import { randomUUID } from 'node:crypto'
import type { Receipt } from '@inktrace/document-core'
import type {
  Invite,
  NewProposal,
  Proposal,
  ProposalStatus,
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
  Account,
  AuthSession,
  Member,
  Role,
  Task,
  UpdateRow,
  User,
} from './types'

const now = () => new Date().toISOString()

export class MemoryStore implements Store {
  users = new Map<string, Account>()
  authSessions = new Map<string, AuthSession>()
  members: Member[] = []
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
  proposals: Proposal[] = []

  async init() {}
  async close() {}

  private blank(id: string, name: string): Account {
    return { id, name, login: null, email: null, password_hash: null, face_embedding: null, face_photo: null, face_enrolled_at: null, created_at: now() }
  }
  async upsertUser(name: string) {
    for (const u of this.users.values()) if (u.name === name && !u.login) return { id: u.id, name: u.name }
    const u = this.blank(randomUUID(), name)
    this.users.set(u.id, u)
    return { id: u.id, name }
  }
  async getUser(id: string) {
    const u = this.users.get(id)
    return u ? { id: u.id, name: u.name } : null
  }
  async createAccount(a: { id: string; login: string; name: string; email: string | null; password_hash: string }) {
    for (const u of this.users.values()) if (u.login === a.login || (a.email && u.email === a.email)) return null
    const u = { ...this.blank(a.id, a.name), login: a.login, email: a.email, password_hash: a.password_hash }
    this.users.set(u.id, u)
    return { ...u }
  }
  async getAccount(id: string) {
    const u = this.users.get(id)
    return u ? { ...u } : null
  }
  async getAccountByLogin(login: string) {
    for (const u of this.users.values()) if (u.login === login || (u.email && u.email === login)) return { ...u }
    return null
  }
  async countAccounts() {
    return [...this.users.values()].filter((u) => u.password_hash).length
  }
  async setPassword(id: string, hash: string) {
    const u = this.users.get(id)
    if (u) u.password_hash = hash
  }
  async setFace(id: string, f: { embedding: number[]; photo: string }) {
    const u = this.users.get(id)
    if (u) Object.assign(u, { face_embedding: f.embedding, face_photo: f.photo, face_enrolled_at: now() })
  }
  async createAuthSession(s: { id: string; user_id: string; expires_at: string }) {
    this.authSessions.set(s.id, { ...s, created_at: now(), revoked_at: null })
  }
  async getAuthSession(id: string) {
    const s = this.authSessions.get(id)
    return s ? { ...s } : null
  }
  async revokeAuthSession(id: string) {
    const s = this.authSessions.get(id)
    if (s) s.revoked_at = now()
  }
  async addMember(m: { project_id: string; user_id: string; role: Role; added_by: string | null }) {
    const cur = this.members.find((x) => x.project_id === m.project_id && x.user_id === m.user_id)
    if (cur) cur.role = m.role
    else {
      const u = this.users.get(m.user_id)
      this.members.push({ ...m, name: u?.name ?? '', login: u?.login ?? null, added_at: now() })
    }
  }
  async removeMember(projectId: string, userId: string) {
    this.members = this.members.filter((x) => !(x.project_id === projectId && x.user_id === userId))
  }
  async getRole(projectId: string, userId: string) {
    return this.members.find((x) => x.project_id === projectId && x.user_id === userId)?.role ?? null
  }
  async listMembers(projectId: string) {
    return this.members.filter((x) => x.project_id === projectId).map((x) => ({ ...x, name: this.users.get(x.user_id)?.name ?? x.name }))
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
  async listProjects(userId?: string, opts: { deleted?: boolean } = {}): Promise<ProjectListItem[]> {
    return [...this.projects.values()]
      .filter((p) => !!p.deleted_at === !!opts.deleted)
      .filter((p) => !userId || this.members.some((m) => m.project_id === p.id && m.user_id === userId))
      .map((p) => {
        const docs = [...this.documents.values()].filter((d) => d.project_id === p.id).sort((a, b) => a.created_at.localeCompare(b.created_at))
        const role = userId ? this.members.find((m) => m.project_id === p.id && m.user_id === userId)?.role ?? null : null
        return { ...p, role, owner_name: p.owner_id ? this.users.get(p.owner_id)?.name ?? null : null, documents: docs.length, main_doc_id: docs[0]?.id ?? null }
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }
  async touchProject(id: string) {
    const p = this.projects.get(id)
    if (p) p.updated_at = now()
  }
  async setProjectDeleted(id: string, by: string | null) {
    const p = this.projects.get(id)
    if (p) Object.assign(p, { deleted_at: by ? now() : null, deleted_by: by })
  }
  invites: Array<Invite & { token_hash: string }> = []
  async createInvite(i: { id: string; project_id: string; token_hash: string; role: Role; created_by: string; expires_at: string }) {
    const row = { ...i, created_at: now(), revoked_at: null, uses: 0 }
    this.invites.push(row)
    const { token_hash: _, ...out } = row
    return { ...out, created_by_name: this.users.get(i.created_by)?.name ?? null }
  }
  async findInvite(tokenHash: string) {
    const r = this.invites.find((x) => x.token_hash === tokenHash)
    if (!r) return null
    const { token_hash: _, ...out } = r
    return { ...out, created_by_name: r.created_by ? this.users.get(r.created_by)?.name ?? null : null }
  }
  async listInvites(projectId: string) {
    const t = now()
    return this.invites
      .filter((x) => x.project_id === projectId && !x.revoked_at && x.expires_at > t)
      .map(({ token_hash: _, ...x }) => ({ ...x, created_by_name: x.created_by ? this.users.get(x.created_by)?.name ?? null : null }))
  }
  async revokeInvite(projectId: string, id: string) {
    const r = this.invites.find((x) => x.id === id && x.project_id === projectId)
    if (r && !r.revoked_at) r.revoked_at = now()
  }
  async countInviteUse(id: string) {
    const r = this.invites.find((x) => x.id === id)
    if (r) r.uses++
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
  async setDocumentAgent(id: string, model: string | null, effort: string | null) {
    const d = this.documents.get(id)
    if (d) Object.assign(d, { agent_model: model, agent_effort: effort })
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

  async addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'role' | 'user_id' | 'text' | 'task_id'> & { i18n?: ChatMessage['i18n'] }) {
    const row: ChatMessage = { ...m, i18n: m.i18n ?? null, user_name: m.user_id ? (this.users.get(m.user_id)?.name ?? null) : null, created_at: now() }
    this.chat.push(row)
    return { ...row }
  }
  async addSignature(s: Omit<SignatureRow, 'created_at' | 'removed_at'>) {
    const row: SignatureRow = { ...s, created_at: now(), removed_at: null }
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

  private proposalView(p: Proposal): Proposal {
    return { ...p, decided_by_name: p.decided_by ? (this.users.get(p.decided_by)?.name ?? null) : null }
  }
  async addProposals(rows: NewProposal[]) {
    const out: Proposal[] = []
    for (const r of rows) {
      const p: Proposal = { ...r, status: 'pending', comment: null, decided_by: null, decided_by_name: null, decided_at: null, op_id: null, created_at: now() }
      this.proposals.push(p)
      out.push(this.proposalView(p))
    }
    return out
  }
  async getProposal(id: string) {
    const p = this.proposals.find((x) => x.id === id)
    return p ? this.proposalView(p) : null
  }
  async listProposals(docId: string, opts: { taskId?: string; status?: ProposalStatus[] } = {}) {
    return this.proposals
      .filter((p) => p.doc_id === docId && (!opts.taskId || p.task_id === opts.taskId) && (!opts.status || opts.status.includes(p.status)))
      .map((p) => this.proposalView(p))
  }
  async decideProposal(id: string, patch: { status: ProposalStatus; decided_by?: string | null; comment?: string | null; op_id?: string | null }) {
    const p = this.proposals.find((x) => x.id === id)
    if (!p) return null
    p.status = patch.status
    if (patch.decided_by !== undefined) p.decided_by = patch.decided_by
    if (patch.comment !== undefined) p.comment = patch.comment
    if (patch.op_id !== undefined) p.op_id = patch.op_id
    p.decided_at = now()
    return this.proposalView(p)
  }
}
