import type { Receipt } from '@inktrace/document-core'

export type SessionKind = 'human' | 'agent' | 'system' | 'revert'
export type DocState = 'initializing' | 'ready' | 'failed'

export interface User {
  id: string
  name: string
}

export interface ProjectRow {
  id: string
  title: string
  owner_id: string | null
  created_at: string
  updated_at: string
}

export interface ProjectListItem extends ProjectRow {
  owner_name: string | null
  documents: number
  main_doc_id: string | null
}

export interface DocumentRow {
  id: string
  project_id: string
  title: string
  state: DocState
  source_name: string | null
  source_sha256: string | null
  source_bytes: number | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface SessionRow {
  id: string
  doc_id: string
  kind: SessionKind
  user_id: string | null
  task_id: string | null
  op_id: string | null
  revoked_at: string | null
  created_at: string
}

export interface ActorRow {
  client_id: number
  doc_id: string
  session_id: string
  kind: SessionKind
  user_id: string | null
  task_id: string | null
}

export interface ActorView extends ActorRow {
  user_name: string | null
  task_title: string | null
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed'

export interface Task {
  id: string
  doc_id: string
  kind: string
  title: string
  params: Record<string, unknown>
  status: TaskStatus
  epoch: number
  created_by: string | null
  progress: Record<string, unknown>
  report: Record<string, unknown> | null
  revert_report: Record<string, unknown> | null
  reverted_at: string | null
  created_at: string
  updated_at: string
}

export interface UpdateRow {
  seq: number
  session_id: string | null
  actor_client: number
  update: Uint8Array
}

export interface LoadedDoc {
  snapshot: Uint8Array | null
  snapshotSeq: number
  updates: UpdateRow[]
  lastSeq: number
}

export interface HistoryItem {
  session_id: string | null
  kind: SessionKind | 'maintenance'
  user_name: string | null
  task_id: string | null
  task_title: string | null
  op_id: string | null
  first_seq: number
  last_seq: number
  updates: number
  first_at: string
  last_at: string
}

export interface ChatMessage {
  id: string
  doc_id: string
  role: 'user' | 'agent'
  user_id: string | null
  user_name: string | null
  text: string
  task_id: string | null
  created_at: string
}

export interface SignatureRow {
  id: string
  doc_id: string
  user_id: string
  user_name: string | null
  spot_id: string
  label: string
  kind: string
  path: string
  sha256: string
  revision: number
  created_at: string
  removed_at: string | null
}

export interface StoredReceipt extends Receipt {
  reverted_at?: string | null
}

export interface Store {
  init(): Promise<void>
  close(): Promise<void>

  upsertUser(name: string): Promise<User>
  getUser(id: string): Promise<User | null>

  createProject(p: { id: string; title: string; owner_id: string | null }): Promise<ProjectRow>
  getProject(id: string): Promise<ProjectRow | null>
  listProjects(): Promise<ProjectListItem[]>
  touchProject(id: string): Promise<void>

  createDocument(d: Omit<DocumentRow, 'created_at' | 'updated_at'>): Promise<DocumentRow>
  getDocument(id: string): Promise<DocumentRow | null>
  listDocuments(projectId: string): Promise<DocumentRow[]>
  setDocumentState(id: string, state: DocState): Promise<void>

  createSession(s: Omit<SessionRow, 'created_at' | 'revoked_at'>): Promise<SessionRow>
  getSession(id: string): Promise<SessionRow | null>
  listSessions(docId: string): Promise<SessionRow[]>
  revokeSessions(ids: string[]): Promise<void>

  /** Bind a client id to a session; false if the id is already bound in this document. */
  bindActor(a: ActorRow): Promise<boolean>
  listActors(docId: string): Promise<ActorView[]>

  loadDoc(docId: string): Promise<LoadedDoc>
  appendUpdate(docId: string, row: UpdateRow): Promise<void>
  updatesBySessions(docId: string, sessionIds: string[]): Promise<Uint8Array[]>
  saveSnapshot(docId: string, seq: number, state: Uint8Array): Promise<void>
  history(docId: string, limit?: number): Promise<HistoryItem[]>

  createTask(t: Pick<Task, 'id' | 'doc_id' | 'kind' | 'title' | 'params' | 'status' | 'epoch' | 'created_by'>): Promise<Task>
  getTask(id: string): Promise<Task | null>
  listTasks(docId: string): Promise<Task[]>
  /** Oldest queued task whose document has no running task; marks it running. */
  claimTask(): Promise<Task | null>
  updateTask(id: string, patch: Partial<Pick<Task, 'status' | 'epoch' | 'progress' | 'report' | 'revert_report' | 'reverted_at'>>): Promise<Task | null>

  getReceipt(opId: string): Promise<StoredReceipt | null>
  saveReceipt(r: Receipt): Promise<void>
  listReceipts(docId: string, taskId?: string): Promise<StoredReceipt[]>
  markReceiptReverted(opId: string): Promise<void>

  /** Project conversation with the agent, oldest first (the last `limit`). */
  addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'role' | 'user_id' | 'text' | 'task_id'>): Promise<ChatMessage>
  listChat(docId: string, limit?: number): Promise<ChatMessage[]>

  addSignature(s: Omit<SignatureRow, 'user_name' | 'created_at' | 'removed_at'>): Promise<SignatureRow>
  listSignatures(docId: string): Promise<SignatureRow[]>
  markSignatureRemoved(id: string): Promise<void>
}
