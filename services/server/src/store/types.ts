import type { Receipt } from '@inktrace/document-core'
import type { Msg } from '@inktrace/i18n'

export type SessionKind = 'human' | 'agent' | 'system' | 'revert'
export type DocState = 'initializing' | 'ready' | 'failed'

export interface User {
  id: string
  name: string
}

export interface Account extends User {
  login: string | null
  email: string | null
  password_hash: string | null
  face_embedding: number[] | null
  face_photo: string | null
  face_enrolled_at: string | null
  created_at: string
}

export interface AuthSession {
  id: string
  user_id: string
  created_at: string
  expires_at: string
  revoked_at: string | null
}

/** owner: everything; editor: edit and sign; signer: read and sign; viewer: read only */
export type Role = 'owner' | 'editor' | 'signer' | 'viewer'
export const ROLES: Role[] = ['owner', 'editor', 'signer', 'viewer']

export interface Member {
  project_id: string
  user_id: string
  role: Role
  name: string
  login: string | null
  added_by: string | null
  added_at: string
}

export interface ProjectRow {
  id: string
  title: string
  owner_id: string | null
  created_at: string
  updated_at: string
  /** in the trash: hidden and closed to everyone; the owner can restore it */
  deleted_at?: string | null
  deleted_by?: string | null
}

/** A share link: whoever opens it while logged in joins the project with `role`. Only a hash of the token is stored. */
export interface Invite {
  id: string
  project_id: string
  role: Role
  created_by: string | null
  created_by_name?: string | null
  created_at: string
  expires_at: string
  revoked_at: string | null
  uses: number
}

/** A sign-up code on an invite-only server: made by the server's admin, good for `max_uses` new accounts. */
export interface SignupCode {
  code: string
  note: string | null
  max_uses: number
  uses: number
  /** the accounts made with it */
  used_by: Array<{ id: string; name: string; login: string | null }>
  created_by: string | null
  created_at: string
  expires_at: string | null
  revoked_at: string | null
}

export interface ProjectListItem extends ProjectRow {
  role: Role | null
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
  /** the agent's model for this document (`source` or `source:model`) and its reasoning effort; null: the server's default */
  agent_model?: string | null
  agent_effort?: string | null
  /** the GitHub repository this project syncs with */
  github?: GithubLink | null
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
  /** read-only sessions (viewers, signers) may sync but not write */
  readonly?: boolean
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
  /** null: a task of a person's own agent, across all their papers (kind "home") */
  doc_id: string | null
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
  /** the agent's working state: where a long task stands, so it can go on after an interruption; not shown to people */
  state?: Record<string, unknown> | null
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
  /** whose conversation with the paper's agent this is: each person has their own, only they see it */
  owner: string | null
  role: 'user' | 'agent'
  user_id: string | null
  user_name: string | null
  text: string
  /** agent replies: the message, so each reader sees it in their language */
  i18n?: Msg | null
  task_id: string | null
  /** what an agent message carries besides words: a plan of decisions waiting for a person */
  data?: ChatData | null
  created_at: string
}

/**
 * Decisions on pending proposals a person asked for in words ("accept all the dash changes"):
 * the agent picks them out, and a person confirms (or the requester said to go ahead at once).
 */
export interface DecisionPlan {
  items: Array<{ ids: string[]; action: 'accept' | 'reject'; comment: string | null }>
  status: 'waiting' | 'done' | 'cancelled'
  /** who asked for it */
  for: string
  /** who confirmed or cancelled it, and what came of it */
  by?: string | null
  by_name?: string | null
  result?: { accepted: number; rejected: number; failed: number } | null
}
export interface ChatData {
  plan?: DecisionPlan
  /** a request a person's own agent made here for them (the task it came from) */
  from_home?: string
}

/** A person's conversation with their own agent, the one for all their papers. */
export interface HomeMessage {
  id: string
  /** whose agent it is */
  user_id: string
  role: 'user' | 'agent'
  text: string
  i18n?: Msg | null
  task_id: string | null
  /** an agent reply: the requests it handed to papers */
  data?: { sent?: Array<{ doc_id: string; task_id: string | null; error?: string | null }> } | null
  created_at: string
}

/** Something the agent keeps in mind for all of a person's papers: said by them, or learned from their notes. */
export interface Memory {
  id: string
  user_id: string
  text: string
  source: 'said' | 'learned'
  /** the project it came from, if any */
  doc_id: string | null
  created_at: string
}

/** One link of a document's signing evidence chain (a signature, a seal, or its withdrawal). */
export interface SignatureRow {
  id: string
  doc_id: string
  event: 'sign' | 'revoke'
  /** for a revoke: the signature it withdraws */
  ref_id: string | null
  user_id: string
  /** account name at signing time (kept even if the account is renamed) */
  user_name: string | null
  user_login: string | null
  spot_id: string
  label: string
  kind: string
  path: string
  /** sha256 of the signature or seal image */
  sha256: string
  /** face check: sha256 of the camera photo and its similarity to the enrolled face */
  photo_sha256: string | null
  photo_path: string | null
  face_score: number | null
  /** sha256 over the whole source (all files) right after this event */
  doc_sha256: string
  revision: number
  /** server time, ISO with milliseconds */
  signed_at: string
  ip: string | null
  user_agent: string | null
  prev_hash: string
  record_hash: string
  created_at: string
  removed_at: string | null
}

export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'superseded' | 'discarded'

/**
 * One piece of an agent's edit in review mode, waiting for a person: replace
 * `before` (anchored in the text by Yjs relative positions, so it follows
 * other people's typing) with `after`.
 */
export interface Proposal {
  id: string
  doc_id: string
  task_id: string
  /** the pieces of one edit share a group, so a sentence can be accepted at once */
  group_id: string
  file_id: string
  path: string
  /** base64 Y.RelativePosition of where `before` starts and ends */
  start_rel: string
  end_rel: string
  before: string
  after: string
  why: string | null
  status: ProposalStatus
  comment: string | null
  decided_by: string | null
  decided_by_name: string | null
  decided_at: string | null
  /** the rejected proposal this one answers */
  revises: string | null
  /** the operation that wrote it, once accepted */
  op_id: string | null
  created_at: string
}

export type NewProposal = Omit<Proposal, 'status' | 'comment' | 'decided_by' | 'decided_by_name' | 'decided_at' | 'op_id' | 'created_at'>

/** A person's own API key for the agent. `secret` is encrypted (AES-256-GCM) and never leaves the server except to the agent worker. */
export interface UserKey {
  id: string
  user_id: string
  provider: 'anthropic' | 'openai' | 'openrouter' | 'compatible'
  label: string
  base_url: string | null
  secret: string
  last4: string
  /** the models the key could use when it was checked */
  models: Array<{ id: string; name: string; efforts?: string[] }>
  created_at: string
}
export type UserKeyView = Omit<UserKey, 'secret'>

/** A project linked to a GitHub repository: a branch, and optionally a folder in it. */
export interface GithubLink {
  repo: string
  branch: string
  /** the folder in the repository that holds the project ('' for the top) */
  dir: string
  /** who linked it: their GitHub token is used when the person syncing has none */
  by: string
  /** the commit last synced, and each project file's git blob hash at that commit */
  sha: string | null
  base: Record<string, string>
  synced_at: string | null
  /** the last push (or the link): the commit message credits who wrote here since */
  pushed_at?: string | null
  /**
   * files where both sides changed the same (or neighbouring) lines at the last pull; InkTrace's
   * lines were kept. `base`: the file's git blob both sides changed it from, to tell who changed what.
   */
  conflicts: Array<{ path: string; lines: number[]; base?: string }>
}

/** A person's GitHub token (sealed) and who it belongs to. */
export interface UserGithub {
  user_id: string
  secret: string
  login: string
  gh_id: number
  name: string | null
  created_at: string
}

/** A person's agent running on their own computer: it signs in with this token (only its hash is stored). */
export interface AgentToken {
  id: string
  user_id: string
  token_hash: string
  host: string | null
  /** the models that computer reported, the last time it checked in */
  sources: unknown[]
  created_at: string
  last_seen_at: string | null
  revoked_at: string | null
}

export interface StoredReceipt extends Receipt {
  reverted_at?: string | null
}

export interface Store {
  init(): Promise<void>
  close(): Promise<void>

  upsertUser(name: string): Promise<User>
  getUser(id: string): Promise<User | null>

  createAccount(a: { id: string; login: string; name: string; email: string | null; password_hash: string; signup_code?: string | null }): Promise<Account | null>
  getAccount(id: string): Promise<Account | null>
  getAccountByLogin(login: string): Promise<Account | null>
  /** accounts that log in with a password */
  countAccounts(): Promise<number>
  /** the first account with a password: whoever set the server up */
  firstAccountId(): Promise<string | null>
  setPassword(id: string, hash: string): Promise<void>
  setFace(id: string, f: { embedding: number[]; photo: string }): Promise<void>
  createAuthSession(s: { id: string; user_id: string; expires_at: string }): Promise<void>
  getAuthSession(id: string): Promise<AuthSession | null>
  revokeAuthSession(id: string): Promise<void>

  addMember(m: { project_id: string; user_id: string; role: Role; added_by: string | null }): Promise<void>
  removeMember(projectId: string, userId: string): Promise<void>
  getRole(projectId: string, userId: string): Promise<Role | null>
  listMembers(projectId: string): Promise<Member[]>

  createProject(p: { id: string; title: string; owner_id: string | null }): Promise<ProjectRow>
  getProject(id: string): Promise<ProjectRow | null>
  /** projects the user is a member of (all projects when userId is omitted); `deleted`: only those in the trash */
  listProjects(userId?: string, opts?: { deleted?: boolean }): Promise<ProjectListItem[]>
  touchProject(id: string): Promise<void>
  /** move to the trash (`by` set) or restore (`by` null) */
  setProjectDeleted(id: string, by: string | null): Promise<void>

  createInvite(i: { id: string; project_id: string; token_hash: string; role: Role; created_by: string; expires_at: string }): Promise<Invite>
  findInvite(tokenHash: string): Promise<Invite | null>
  /** links that are not revoked or expired */
  listInvites(projectId: string): Promise<Invite[]>
  revokeInvite(projectId: string, id: string): Promise<void>
  countInviteUse(id: string): Promise<void>

  createSignupCodes(codes: Array<{ code: string; note: string | null; max_uses: number; created_by: string; expires_at: string | null }>): Promise<void>
  /** newest first */
  listSignupCodes(): Promise<SignupCode[]>
  /** take one use of a code; false when it is unknown, revoked, expired or used up */
  claimSignupCode(code: string): Promise<boolean>
  /** give a use back (the account could not be made after all) */
  releaseSignupCode(code: string): Promise<void>
  revokeSignupCode(code: string): Promise<void>

  createDocument(d: Omit<DocumentRow, 'created_at' | 'updated_at'>): Promise<DocumentRow>
  getDocument(id: string): Promise<DocumentRow | null>
  listDocuments(projectId: string): Promise<DocumentRow[]>
  setDocumentState(id: string, state: DocState): Promise<void>
  setDocumentAgent(id: string, model: string | null, effort: string | null): Promise<void>
  setDocumentGithub(id: string, link: GithubLink | null): Promise<void>
  setUserGithub(g: Omit<UserGithub, 'created_at'>): Promise<void>
  getUserGithub(userId: string): Promise<UserGithub | null>
  deleteUserGithub(userId: string): Promise<void>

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
  /** a person's tasks in all their papers and their own agent's, newest first */
  listTasksByUser(userId: string, opts?: { since?: string; limit?: number }): Promise<Task[]>
  /** the worker is still at it: keeps the task from being taken over */
  beatTask(id: string): Promise<Task | null>
  updateTask(id: string, patch: Partial<Pick<Task, 'status' | 'epoch' | 'progress' | 'report' | 'revert_report' | 'reverted_at' | 'state'>>): Promise<Task | null>

  getReceipt(opId: string): Promise<StoredReceipt | null>
  saveReceipt(r: Receipt): Promise<void>
  listReceipts(docId: string, taskId?: string): Promise<StoredReceipt[]>
  markReceiptReverted(opId: string): Promise<void>

  /** Project conversation with the agent, oldest first (the last `limit`). */
  addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'owner' | 'role' | 'user_id' | 'text' | 'task_id'> & { i18n?: Msg | null; data?: ChatData | null }): Promise<ChatMessage>
  /** one person's conversation with a paper's agent */
  listChat(docId: string, owner: string, limit?: number): Promise<ChatMessage[]>
  getChat(id: string): Promise<ChatMessage | null>
  setChatData(id: string, data: ChatData | null): Promise<void>

  /** a person's conversation with their own agent, oldest first (the last `limit`) */
  addHome(m: Pick<HomeMessage, 'id' | 'user_id' | 'role' | 'text' | 'task_id'> & { i18n?: Msg | null; data?: HomeMessage['data'] }): Promise<HomeMessage>
  listHome(userId: string, limit?: number): Promise<HomeMessage[]>
  setHomeData(id: string, data: HomeMessage['data']): Promise<void>

  /** what the agent keeps in mind for a person, oldest first */
  listMemories(userId: string): Promise<Memory[]>
  addMemory(m: Omit<Memory, 'created_at'>): Promise<Memory>
  deleteMemory(userId: string, id: string): Promise<void>

  addUserKey(k: Omit<UserKey, 'created_at'>): Promise<UserKeyView>
  listUserKeys(userId: string): Promise<UserKeyView[]>
  getUserKey(id: string): Promise<UserKey | null>
  setUserKeyModels(id: string, models: UserKey['models']): Promise<void>
  deleteUserKey(userId: string, id: string): Promise<void>

  /** a new token revokes the person's earlier ones */
  createAgentToken(t: { id: string; user_id: string; token_hash: string }): Promise<AgentToken>
  findAgentToken(tokenHash: string): Promise<AgentToken | null>
  /** the person's live token, if any */
  agentTokenOf(userId: string): Promise<AgentToken | null>
  seenAgentToken(id: string, p: { host?: string | null; sources?: unknown[] }): Promise<void>
  revokeAgentTokens(userId: string): Promise<void>
  /**
   * The oldest task to do: queued, with nothing running on its document (for a person's own agent:
   * none of theirs running), or running with no word from its worker for `staleMs` (a worker that
   * stopped: taken over, with a new epoch, to go on from its state). Marks it running.
   * `local`: tasks for a person's own computer (`userId`: theirs) or, false, for the server's worker.
   */
  claimTask(filter?: { local?: boolean; userId?: string; staleMs?: number }): Promise<Task | null>

  addProposals(rows: NewProposal[]): Promise<Proposal[]>
  getProposal(id: string): Promise<Proposal | null>
  /** oldest first */
  listProposals(docId: string, opts?: { taskId?: string; status?: ProposalStatus[] }): Promise<Proposal[]>
  decideProposal(id: string, patch: { status: ProposalStatus; decided_by?: string | null; comment?: string | null; op_id?: string | null }): Promise<Proposal | null>

  /** append to the document's evidence chain; prev_hash/record_hash are computed by the caller */
  addSignature(s: Omit<SignatureRow, 'created_at' | 'removed_at'>): Promise<SignatureRow>
  listSignatures(docId: string): Promise<SignatureRow[]>
  markSignatureRemoved(id: string): Promise<void>
}
