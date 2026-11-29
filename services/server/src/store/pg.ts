/** PostgreSQL store. Schema is created idempotently on start (M0; real migrations later). */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Receipt } from '@inktrace/document-core'
import type { Actor, ActorView, DocRow, DocState, Session, Store, StoredReceipt, Task, UpdateRow, User } from './types'

const SCHEMA = `
create table if not exists users (
  id text primary key,
  name text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists documents (
  id text primary key,
  title text not null,
  created_by text references users(id),
  created_at timestamptz not null default now()
);
create table if not exists actors (
  client_id bigint primary key,
  doc_id text not null references documents(id),
  kind text not null check (kind in ('system','human','agent','revert')),
  user_id text references users(id),
  session_id text,
  task_id text,
  created_at timestamptz not null default now()
);
create index if not exists actors_doc_idx on actors(doc_id);
create table if not exists sessions (
  id text primary key,
  doc_id text not null references documents(id),
  user_id text not null references users(id),
  client_id bigint not null references actors(client_id),
  created_at timestamptz not null default now()
);
create table if not exists doc_updates (
  doc_id text not null references documents(id),
  seq bigint not null,
  actor_client bigint not null,
  op_id text,
  task_id text,
  update bytea not null,
  created_at timestamptz not null default now(),
  primary key (doc_id, seq)
);
create index if not exists doc_updates_actor_idx on doc_updates(doc_id, actor_client);
create index if not exists doc_updates_op_idx on doc_updates(op_id) where op_id is not null;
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
  actor_client bigint not null,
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
`

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null))

function toTask(r: any): Task {
  return {
    ...r,
    epoch: Number(r.epoch),
    actor_client: Number(r.actor_client),
    reverted_at: iso(r.reverted_at),
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  }
}

export class PgStore implements Store {
  pool: pg.Pool
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 })
  }
  async init() {
    await this.pool.query(SCHEMA)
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

  async createDoc(d: { id: string; title: string; created_by: string | null }): Promise<DocRow> {
    const r = await this.pool.query(
      `insert into documents(id, title, created_by) values ($1,$2,$3) returning id, title, created_by, created_at`,
      [d.id, d.title, d.created_by],
    )
    return { ...r.rows[0], created_at: iso(r.rows[0].created_at) }
  }
  async getDoc(id: string) {
    const r = await this.pool.query(`select id, title, created_by, created_at from documents where id = $1`, [id])
    return r.rows[0] ? { ...r.rows[0], created_at: iso(r.rows[0].created_at) } : null
  }
  async listDocs() {
    const r = await this.pool.query(`select id, title, created_by, created_at from documents order by created_at desc limit 200`)
    return r.rows.map((x) => ({ ...x, created_at: iso(x.created_at) }))
  }

  async loadDocState(docId: string): Promise<DocState> {
    const s = await this.pool.query(`select seq, state from doc_snapshots where doc_id = $1 order by seq desc limit 1`, [docId])
    const snapSeq = s.rows[0] ? Number(s.rows[0].seq) : 0
    const u = await this.pool.query(
      `select seq, actor_client, op_id, task_id, update from doc_updates where doc_id = $1 and seq > $2 order by seq`,
      [docId, snapSeq],
    )
    const updates: UpdateRow[] = u.rows.map((x) => ({
      seq: Number(x.seq),
      update: new Uint8Array(x.update),
      actor: Number(x.actor_client),
      op_id: x.op_id,
      task_id: x.task_id,
    }))
    return {
      snapshot: s.rows[0] ? new Uint8Array(s.rows[0].state) : null,
      snapshotSeq: snapSeq,
      updates,
      lastSeq: updates.length ? updates[updates.length - 1].seq : snapSeq,
    }
  }
  async appendUpdate(docId: string, row: UpdateRow) {
    await this.pool.query(
      `insert into doc_updates(doc_id, seq, actor_client, op_id, task_id, update) values ($1,$2,$3,$4,$5,$6)`,
      [docId, row.seq, row.actor, row.op_id, row.task_id, Buffer.from(row.update)],
    )
  }
  async updatesByActor(docId: string, actor: number) {
    const r = await this.pool.query(`select update from doc_updates where doc_id = $1 and actor_client = $2 order by seq`, [docId, actor])
    return r.rows.map((x) => new Uint8Array(x.update))
  }
  async updatesByOp(opId: string) {
    const r = await this.pool.query(`select update from doc_updates where op_id = $1 order by seq`, [opId])
    return r.rows.map((x) => new Uint8Array(x.update))
  }
  async saveSnapshot(docId: string, seq: number, state: Uint8Array) {
    await this.pool.query(
      `insert into doc_snapshots(doc_id, seq, state) values ($1,$2,$3) on conflict do nothing`,
      [docId, seq, Buffer.from(state)],
    )
  }

  async createActor(a: Actor) {
    const r = await this.pool.query(
      `insert into actors(client_id, doc_id, kind, user_id, session_id, task_id) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [a.client_id, a.doc_id, a.kind, a.user_id, a.session_id, a.task_id],
    )
    return r.rowCount === 1
  }
  async listActors(docId: string): Promise<ActorView[]> {
    const r = await this.pool.query(
      `select a.client_id, a.doc_id, a.kind, a.user_id, a.session_id, a.task_id, u.name as user_name, t.title as task_title
         from actors a left join users u on u.id = a.user_id left join tasks t on t.id = a.task_id
        where a.doc_id = $1`,
      [docId],
    )
    return r.rows.map((x) => ({ ...x, client_id: Number(x.client_id) }))
  }

  async createSession(s: Session) {
    await this.pool.query(`insert into sessions(id, doc_id, user_id, client_id) values ($1,$2,$3,$4)`, [s.id, s.doc_id, s.user_id, s.client_id])
  }
  async getSession(id: string) {
    const r = await this.pool.query(`select id, doc_id, user_id, client_id from sessions where id = $1`, [id])
    return r.rows[0] ? { ...r.rows[0], client_id: Number(r.rows[0].client_id) } : null
  }

  async createTask(t: Parameters<Store['createTask']>[0]) {
    const r = await this.pool.query(
      `insert into tasks(id, doc_id, kind, title, params, status, epoch, actor_client, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [t.id, t.doc_id, t.kind, t.title, JSON.stringify(t.params), t.status, t.epoch, t.actor_client, t.created_by],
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
      if (e && e.code === '23505') return null // another worker won the per-document slot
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
}
