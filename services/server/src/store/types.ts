import type { Receipt } from '@inktrace/document-core'

export type ActorKind = 'system' | 'human' | 'agent' | 'revert'

export interface User {
  id: string
  name: string
}

export interface DocRow {
  id: string
  title: string
  created_by: string | null
  created_at: string
}

export interface Actor {
  client_id: number
  doc_id: string
  kind: ActorKind
  user_id: string | null
  session_id: string | null
  task_id: string | null
}

export interface ActorView extends Actor {
  user_name: string | null
  task_title: string | null
}

export interface Session {
  id: string
  doc_id: string
  user_id: string
  client_id: number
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
  actor_client: number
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
  update: Uint8Array
  actor: number
  op_id: string | null
  task_id: string | null
}

export interface DocState {
  snapshot: Uint8Array | null
  snapshotSeq: number
  updates: UpdateRow[]
  lastSeq: number
}

export interface StoredReceipt extends Receipt {
  reverted_at?: string | null
}

export interface Store {
  init(): Promise<void>
  close(): Promise<void>

  upsertUser(name: string): Promise<User>
  getUser(id: string): Promise<User | null>

  createDoc(doc: { id: string; title: string; created_by: string | null }): Promise<DocRow>
  getDoc(id: string): Promise<DocRow | null>
  listDocs(): Promise<DocRow[]>

  loadDocState(docId: string): Promise<DocState>
  appendUpdate(docId: string, row: UpdateRow): Promise<void>
  updatesByActor(docId: string, actor: number): Promise<Uint8Array[]>
  updatesByOp(opId: string): Promise<Uint8Array[]>
  saveSnapshot(docId: string, seq: number, state: Uint8Array): Promise<void>

  /** Inserts an actor; returns false when the client id is already taken. */
  createActor(a: Actor): Promise<boolean>
  listActors(docId: string): Promise<ActorView[]>

  createSession(s: Session): Promise<void>
  getSession(id: string): Promise<Session | null>

  createTask(t: Omit<Task, 'created_at' | 'updated_at' | 'progress' | 'report' | 'revert_report' | 'reverted_at'>): Promise<Task>
  getTask(id: string): Promise<Task | null>
  listTasks(docId: string): Promise<Task[]>
  /** Oldest queued task whose document has no running task; marks it running. */
  claimTask(): Promise<Task | null>
  updateTask(id: string, patch: Partial<Pick<Task, 'status' | 'epoch' | 'progress' | 'report' | 'revert_report' | 'reverted_at'>>): Promise<Task | null>

  getReceipt(opId: string): Promise<StoredReceipt | null>
  saveReceipt(r: Receipt): Promise<void>
  listReceipts(docId: string, taskId?: string): Promise<StoredReceipt[]>
  markReceiptReverted(opId: string): Promise<void>
}
