/** PostgreSQL store. Schema v2 is created idempotently on start (real migrations later). */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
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

const SCHEMA = `
create table if not exists schema_info (version int not null);
create table if not exists users (
  id text primary key,
  name text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists projects (
  id text primary key,
  title text not null,
  owner_id text references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists documents (
  id text primary key,
  project_id text not null references projects(id),
  title text not null,
  state text not null check (state in ('initializing','ready','failed')),
  source_name text,
  source_sha256 text,
  source_bytes int,
  created_by text references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists documents_project_idx on documents(project_id);
create table if not exists sessions (
  id text primary key,
  doc_id text not null references documents(id),
  kind text not null check (kind in ('human','agent','system','revert')),
  user_id text references users(id),
  task_id text,
  op_id text,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists sessions_doc_idx on sessions(doc_id);
create index if not exists sessions_task_idx on sessions(task_id) where task_id is not null;
create table if not exists actors (
  doc_id text not null references documents(id),
  client_id bigint not null,
  session_id text not null references sessions(id),
  kind text not null,
  user_id text references users(id),
  task_id text,
  created_at timestamptz not null default now(),
  primary key (doc_id, client_id)
);
create table if not exists doc_updates (
  doc_id text not null references documents(id),
  seq bigint not null,
  session_id text,
  actor_client bigint not null,
  update bytea not null,
  created_at timestamptz not null default now(),
  primary key (doc_id, seq)
);
create index if not exists doc_updates_session_idx on doc_updates(doc_id, session_id);
create table if not exists doc_snapshots (
  doc_id text not null references documents(id),
  seq bigint not null,
  state bytea not null,
  created_at timestamptz not null default now(),
  primary key (doc_id, seq)
);
create table if not exists tasks (
  id text primary key,
  doc_id text not null references documents(id),
  kind text not null,
  title text not null,
  params jsonb not null,
  status text not null,
  epoch int not null default 1,
  created_by text references users(id),
  progress jsonb not null default '{}'::jsonb,
  report jsonb,
  revert_report jsonb,
  reverted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tasks_queue_idx on tasks(status, created_at);
create unique index if not exists tasks_one_running_per_doc on tasks(doc_id) where status = 'running';
create table if not exists receipts (
  op_id text primary key,
  doc_id text not null,
  task_id text,
  status text not null,
  body jsonb not null,
  reverted_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists receipts_doc_task_idx on receipts(doc_id, task_id);
create table if not exists chat_messages (
  seq bigserial primary key,
  id text not null unique,
  doc_id text not null references documents(id),
  role text not null check (role in ('user','agent')),
  user_id text references users(id),
  text text not null,
  task_id text,
  created_at timestamptz not null default now()
);
create index if not exists chat_messages_doc_idx on chat_messages(doc_id, seq);
create table if not exists signatures (
  id text primary key,
  doc_id text not null references documents(id),
  user_id text not null references users(id),
  spot_id text not null,
  label text not null,
  kind text not null,
  path text not null,
  sha256 text not null,
  revision bigint not null,
  created_at timestamptz not null default now(),
  removed_at timestamptz
);
create index if not exists signatures_doc_idx on signatures(doc_id, created_at);
`

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null))
const toTask = (r: any): Task => ({ ...r, epoch: Number(r.epoch), reverted_at: iso(r.reverted_at), created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)! })
const toDoc = (r: any): DocumentRow => ({ ...r, source_bytes: r.source_bytes === null ? null : Number(r.source_bytes), created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)! })
const toSession = (r: any): SessionRow => ({ ...r, revoked_at: iso(r.revoked_at), created_at: iso(r.created_at)! })
const toProject = (r: any): ProjectRow => ({ ...r, created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)! })

export class PgStore implements Store {
  pool: pg.Pool
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 })
  }
  async init() {
    // Schema v1 (M0) used different tables; a dev database from M0 must be reset.
    const old = await this.pool.query(`select 1 from information_schema.columns where table_name = 'tasks' and column_name = 'actor_client'`)
    if (old.rowCount) throw new Error('database has the M0 schema; reset it (scripts/run.sh down --db && docker volume rm inktrace_inktrace-pg)')
    await this.pool.query(SCHEMA)
    // Schema v3 (LaTeX workspaces): rooms written by v2 hold SuperDoc content instead.
    const v = await this.pool.query(`select max(version) as v from schema_info`)
    const version = v.rows[0]?.v === null || v.rows[0]?.v === undefined ? null : Number(v.rows[0].v)
    if (version === null) {
      const docs = await this.pool.query(`select 1 from documents limit 1`)
      if (docs.rowCount) throw new Error('database holds SuperDoc (v2) rooms; reset it (scripts/run.sh down --db && docker volume rm inktrace_inktrace-pg)')
      await this.pool.query(`insert into schema_info(version) values (3)`)
    } else if (version < 3) throw new Error(`database schema v${version} is older than v3; reset the dev database`)
  }
  async close() {
    await this.pool.end()
  }

  async upsertUser(name: string): Promise<User> {
    const r = await this.pool.query(
      `insert into users(id, name) values ($1, $2) on conflict (name) do update set name = excluded.name returning id, name`,
      [randomUUID(), name],
    )
    return r.rows[0]
  }
  async getUser(id: string) {
    const r = await this.pool.query(`select id, name from users where id = $1`, [id])
    return r.rows[0] ?? null
  }

  async createProject(p: { id: string; title: string; owner_id: string | null }) {
    const r = await this.pool.query(`insert into projects(id, title, owner_id) values ($1,$2,$3) returning *`, [p.id, p.title, p.owner_id])
    return toProject(r.rows[0])
  }
  async getProject(id: string) {
    const r = await this.pool.query(`select * from projects where id = $1`, [id])
    return r.rows[0] ? toProject(r.rows[0]) : null
  }
  async listProjects(): Promise<ProjectListItem[]> {
    const r = await this.pool.query(`
      select p.*, u.name as owner_name,
             (select count(*) from documents d where d.project_id = p.id)::int as documents,
             (select d.id from documents d where d.project_id = p.id order by d.created_at limit 1) as main_doc_id
        from projects p left join users u on u.id = p.owner_id
       order by p.updated_at desc limit 500`)
    return r.rows.map((x) => ({ ...toProject(x), owner_name: x.owner_name, documents: Number(x.documents), main_doc_id: x.main_doc_id }))
  }
  async touchProject(id: string) {
    await this.pool.query(`update projects set updated_at = now() where id = $1`, [id])
  }

  async createDocument(d: Omit<DocumentRow, 'created_at' | 'updated_at'>) {
    const r = await this.pool.query(
      `insert into documents(id, project_id, title, state, source_name, source_sha256, source_bytes, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [d.id, d.project_id, d.title, d.state, d.source_name, d.source_sha256, d.source_bytes, d.created_by],
    )
    return toDoc(r.rows[0])
  }
  async getDocument(id: string) {
    const r = await this.pool.query(`select * from documents where id = $1`, [id])
    return r.rows[0] ? toDoc(r.rows[0]) : null
  }
  async listDocuments(projectId: string) {
    const r = await this.pool.query(`select * from documents where project_id = $1 order by created_at`, [projectId])
    return r.rows.map(toDoc)
  }
  async setDocumentState(id: string, state: DocumentRow['state']) {
    await this.pool.query(`update documents set state = $2, updated_at = now() where id = $1`, [id, state])
  }

  async createSession(s: Omit<SessionRow, 'created_at' | 'revoked_at'>) {
    const r = await this.pool.query(
      `insert into sessions(id, doc_id, kind, user_id, task_id, op_id) values ($1,$2,$3,$4,$5,$6) returning *`,
      [s.id, s.doc_id, s.kind, s.user_id, s.task_id, s.op_id],
    )
    return toSession(r.rows[0])
  }
  async getSession(id: string) {
    const r = await this.pool.query(`select * from sessions where id = $1`, [id])
    return r.rows[0] ? toSession(r.rows[0]) : null
  }
  async listSessions(docId: string) {
    const r = await this.pool.query(`select * from sessions where doc_id = $1`, [docId])
    return r.rows.map(toSession)
  }
  async revokeSessions(ids: string[]) {
    if (!ids.length) return
    await this.pool.query(`update sessions set revoked_at = coalesce(revoked_at, now()) where id = any($1)`, [ids])
  }

  async bindActor(a: ActorRow) {
    const r = await this.pool.query(
      `insert into actors(doc_id, client_id, session_id, kind, user_id, task_id) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [a.doc_id, a.client_id, a.session_id, a.kind, a.user_id, a.task_id],
    )
    return r.rowCount === 1
  }
  async listActors(docId: string): Promise<ActorView[]> {
    const r = await this.pool.query(
      `select a.client_id, a.doc_id, a.session_id, a.kind, a.user_id, a.task_id, u.name as user_name, t.title as task_title
         from actors a left join users u on u.id = a.user_id left join tasks t on t.id = a.task_id
        where a.doc_id = $1`,
      [docId],
    )
    return r.rows.map((x) => ({ ...x, client_id: Number(x.client_id) }))
  }

  async loadDoc(docId: string): Promise<LoadedDoc> {
    const s = await this.pool.query(`select seq, state from doc_snapshots where doc_id = $1 order by seq desc limit 1`, [docId])
    const snapSeq = s.rows[0] ? Number(s.rows[0].seq) : 0
    const u = await this.pool.query(
      `select seq, session_id, actor_client, update from doc_updates where doc_id = $1 and seq > $2 order by seq`,
      [docId, snapSeq],
    )
    const updates: UpdateRow[] = u.rows.map((x) => ({
      seq: Number(x.seq),
      session_id: x.session_id,
      actor_client: Number(x.actor_client),
      update: new Uint8Array(x.update),
    }))
    const last = await this.pool.query(`select coalesce(max(seq), 0) as m from doc_updates where doc_id = $1`, [docId])
    return {
      snapshot: s.rows[0] ? new Uint8Array(s.rows[0].state) : null,
      snapshotSeq: snapSeq,
      updates,
      lastSeq: Math.max(Number(last.rows[0].m), snapSeq),
    }
  }
  async appendUpdate(docId: string, row: UpdateRow) {
    await this.pool.query(
      `insert into doc_updates(doc_id, seq, session_id, actor_client, update) values ($1,$2,$3,$4,$5)`,
      [docId, row.seq, row.session_id, row.actor_client, Buffer.from(row.update)],
    )
  }
  async updatesBySessions(docId: string, sessionIds: string[]) {
    if (!sessionIds.length) return []
    const r = await this.pool.query(`select update from doc_updates where doc_id = $1 and session_id = any($2) order by seq`, [docId, sessionIds])
    return r.rows.map((x) => new Uint8Array(x.update))
  }
  async saveSnapshot(docId: string, seq: number, state: Uint8Array) {
    await this.pool.query(`insert into doc_snapshots(doc_id, seq, state) values ($1,$2,$3) on conflict do nothing`, [docId, seq, Buffer.from(state)])
  }
  async history(docId: string, limit = 200): Promise<HistoryItem[]> {
    const r = await this.pool.query(
      `select u.session_id, coalesce(s.kind, 'maintenance') as kind, us.name as user_name, s.task_id, t.title as task_title, s.op_id,
              min(u.seq) as first_seq, max(u.seq) as last_seq, count(*)::int as updates, min(u.created_at) as first_at, max(u.created_at) as last_at
         from doc_updates u
         left join sessions s on s.id = u.session_id
         left join users us on us.id = s.user_id
         left join tasks t on t.id = s.task_id
        where u.doc_id = $1
        group by u.session_id, s.kind, us.name, s.task_id, t.title, s.op_id
        order by max(u.seq) desc
        limit $2`,
      [docId, limit],
    )
    return r.rows.map((x) => ({
      ...x,
      first_seq: Number(x.first_seq),
      last_seq: Number(x.last_seq),
      first_at: iso(x.first_at)!,
      last_at: iso(x.last_at)!,
    }))
  }

  async createTask(t: Pick<Task, 'id' | 'doc_id' | 'kind' | 'title' | 'params' | 'status' | 'epoch' | 'created_by'>) {
    const r = await this.pool.query(
      `insert into tasks(id, doc_id, kind, title, params, status, epoch, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [t.id, t.doc_id, t.kind, t.title, JSON.stringify(t.params), t.status, t.epoch, t.created_by],
    )
    return toTask(r.rows[0])
  }
  async getTask(id: string) {
    const r = await this.pool.query(`select * from tasks where id = $1`, [id])
    return r.rows[0] ? toTask(r.rows[0]) : null
  }
  async listTasks(docId: string) {
    const r = await this.pool.query(`select * from tasks where doc_id = $1 order by created_at desc limit 100`, [docId])
    return r.rows.map(toTask)
  }
  async claimTask() {
    try {
      const r = await this.pool.query(
        `update tasks set status = 'running', updated_at = now()
          where id = (
            select t.id from tasks t
             where t.status = 'queued'
               and not exists (select 1 from tasks r where r.doc_id = t.doc_id and r.status = 'running')
             order by t.created_at
             for update skip locked
             limit 1)
          returning *`,
      )
      return r.rows[0] ? toTask(r.rows[0]) : null
    } catch (e: any) {
      if (e && e.code === '23505') return null
      throw e
    }
  }
  async updateTask(id: string, patch: Parameters<Store['updateTask']>[1]) {
    const cols: string[] = []
    const vals: unknown[] = []
    for (const [k, v] of Object.entries(patch)) {
      vals.push(k === 'progress' || k === 'report' || k === 'revert_report' ? JSON.stringify(v) : v)
      cols.push(`${k} = $${vals.length}`)
    }
    if (!cols.length) return this.getTask(id)
    vals.push(id)
    const r = await this.pool.query(`update tasks set ${cols.join(', ')}, updated_at = now() where id = $${vals.length} returning *`, vals)
    return r.rows[0] ? toTask(r.rows[0]) : null
  }

  async getReceipt(opId: string) {
    const r = await this.pool.query(`select body, reverted_at from receipts where op_id = $1`, [opId])
    return r.rows[0] ? { ...r.rows[0].body, reverted_at: iso(r.rows[0].reverted_at) } : null
  }
  async saveReceipt(rc: Receipt) {
    await this.pool.query(
      `insert into receipts(op_id, doc_id, task_id, status, body) values ($1,$2,$3,$4,$5) on conflict (op_id) do nothing`,
      [rc.op_id, rc.doc_id, rc.task_id, rc.status, JSON.stringify(rc)],
    )
  }
  async listReceipts(docId: string, taskId?: string) {
    const r = taskId
      ? await this.pool.query(`select body, reverted_at from receipts where doc_id = $1 and task_id = $2 order by created_at`, [docId, taskId])
      : await this.pool.query(`select body, reverted_at from receipts where doc_id = $1 order by created_at desc limit 500`, [docId])
    return r.rows.map((x) => ({ ...x.body, reverted_at: iso(x.reverted_at) }) as StoredReceipt)
  }
  async markReceiptReverted(opId: string) {
    await this.pool.query(`update receipts set reverted_at = now() where op_id = $1`, [opId])
  }

  async addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'role' | 'user_id' | 'text' | 'task_id'>) {
    await this.pool.query(`insert into chat_messages(id, doc_id, role, user_id, text, task_id) values ($1,$2,$3,$4,$5,$6)`, [m.id, m.doc_id, m.role, m.user_id, m.text, m.task_id])
    return (await this.listChat(m.doc_id, 1))[0]
  }
  async addSignature(s: Omit<SignatureRow, 'user_name' | 'created_at' | 'removed_at'>) {
    await this.pool.query(
      `insert into signatures(id, doc_id, user_id, spot_id, label, kind, path, sha256, revision) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [s.id, s.doc_id, s.user_id, s.spot_id, s.label, s.kind, s.path, s.sha256, s.revision],
    )
    return (await this.listSignatures(s.doc_id)).find((x) => x.id === s.id)!
  }
  async listSignatures(docId: string) {
    const r = await this.pool.query(`select s.*, u.name as user_name from signatures s join users u on u.id = s.user_id where s.doc_id = $1 order by s.created_at`, [docId])
    return r.rows.map((x) => ({ ...x, revision: Number(x.revision), created_at: iso(x.created_at)!, removed_at: iso(x.removed_at) }) as SignatureRow)
  }
  async markSignatureRemoved(id: string) {
    await this.pool.query(`update signatures set removed_at = now() where id = $1`, [id])
  }
  async listChat(docId: string, limit = 200) {
    const r = await this.pool.query(
      `select * from (select c.seq, c.id, c.doc_id, c.role, c.user_id, u.name as user_name, c.text, c.task_id, c.created_at
         from chat_messages c left join users u on u.id = c.user_id where c.doc_id = $1 order by c.seq desc limit $2) x order by seq`,
      [docId, limit],
    )
    return r.rows.map(({ seq: _seq, ...x }) => ({ ...x, created_at: iso(x.created_at)! }) as ChatMessage)
  }
}
