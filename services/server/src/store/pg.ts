/** PostgreSQL store. Schema v2 is created idempotently on start (real migrations later). */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Receipt } from '@inktrace/document-core'
import type { Invite, SignupCode, GithubLink, UserGithub, NewProposal, Proposal, ProposalStatus, AgentToken, UserKey, UserKeyView, 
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
  Memory,
  HomeMessage,
  SignatureRow,
  Account,
  Member,
  Role,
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

// v4: real accounts, login sessions, project members, read-only room sessions, signing evidence chain
const MIGRATE = `
alter table users drop constraint if exists users_name_key;
alter table users add column if not exists login text;
alter table users add column if not exists email text;
alter table users add column if not exists password_hash text;
alter table users add column if not exists face_embedding jsonb;
alter table users add column if not exists face_photo text;
alter table users add column if not exists face_enrolled_at timestamptz;
create unique index if not exists users_login_idx on users(login) where login is not null;
create unique index if not exists users_email_idx on users(email) where email is not null;
create table if not exists auth_sessions (
  id text primary key,
  user_id text not null references users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create table if not exists project_members (
  project_id text not null references projects(id),
  user_id text not null references users(id),
  role text not null check (role in ('owner','editor','signer','viewer')),
  added_by text references users(id),
  added_at timestamptz not null default now(),
  primary key (project_id, user_id)
);
create index if not exists project_members_user_idx on project_members(user_id);
insert into project_members(project_id, user_id, role) select id, owner_id, 'owner' from projects where owner_id is not null on conflict do nothing;
alter table sessions add column if not exists readonly boolean not null default false;
alter table signatures add column if not exists event text not null default 'sign';
alter table signatures add column if not exists ref_id text;
alter table signatures add column if not exists user_name text;
alter table signatures add column if not exists user_login text;
alter table signatures add column if not exists photo_sha256 text;
alter table signatures add column if not exists photo_path text;
alter table signatures add column if not exists face_score double precision;
alter table signatures add column if not exists doc_sha256 text not null default '';
alter table signatures add column if not exists signed_at text not null default '';
alter table signatures add column if not exists ip text;
alter table signatures add column if not exists user_agent text;
alter table signatures add column if not exists prev_hash text not null default '';
alter table signatures add column if not exists record_hash text not null default '';
alter table chat_messages add column if not exists i18n jsonb;
alter table chat_messages add column if not exists data jsonb;
alter table chat_messages add column if not exists owner text;
update chat_messages set owner = user_id where owner is null and role = 'user';
update chat_messages c set owner = t.created_by from tasks t where c.owner is null and c.role = 'agent' and t.id = c.task_id and t.created_by is not null;
update chat_messages c set owner = (select p.user_id from chat_messages p where p.doc_id = c.doc_id and p.role = 'user' and p.seq < c.seq order by p.seq desc limit 1) where c.owner is null and c.role = 'agent';
create index if not exists chat_messages_owner_idx on chat_messages(doc_id, owner, seq);
create table if not exists user_memories (
  id text primary key,
  user_id text not null references users(id),
  text text not null,
  source text not null default 'said' check (source in ('said','learned')),
  doc_id text,
  created_at timestamptz not null default now()
);
create index if not exists user_memories_user_idx on user_memories(user_id, created_at);
alter table tasks alter column doc_id drop not null;
alter table tasks add column if not exists state jsonb;
create index if not exists tasks_user_idx on tasks(created_by, created_at);
create table if not exists home_messages (
  seq bigserial primary key,
  id text not null unique,
  user_id text not null references users(id),
  role text not null check (role in ('user','agent')),
  text text not null,
  i18n jsonb,
  data jsonb,
  task_id text,
  created_at timestamptz not null default now()
);
create index if not exists home_messages_user_idx on home_messages(user_id, seq);
alter table projects add column if not exists deleted_at timestamptz;
alter table projects add column if not exists deleted_by text;
create table if not exists project_invites (
  id text primary key,
  project_id text not null references projects(id),
  token_hash text not null unique,
  role text not null check (role in ('editor','signer','viewer')),
  created_by text references users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  uses integer not null default 0
);
create index if not exists project_invites_project_idx on project_invites(project_id);
alter table documents add column if not exists github jsonb;
create table if not exists user_github (
  user_id text primary key references users(id),
  secret text not null,
  login text not null,
  gh_id bigint not null,
  name text,
  created_at timestamptz not null default now()
);
alter table documents add column if not exists agent_model text;
alter table documents add column if not exists agent_effort text;
create table if not exists proposals (
  seq bigserial,
  id text primary key,
  doc_id text not null references documents(id),
  task_id text not null references tasks(id),
  group_id text not null,
  file_id text not null,
  path text not null,
  start_rel text not null,
  end_rel text not null,
  before text not null,
  after text not null,
  why text,
  status text not null default 'pending' check (status in ('pending','accepted','rejected','superseded','discarded')),
  comment text,
  decided_by text references users(id),
  decided_at timestamptz,
  revises text,
  op_id text,
  created_at timestamptz not null default now()
);
create index if not exists proposals_doc_idx on proposals(doc_id, status);
create table if not exists user_keys (
  id text primary key,
  user_id text not null references users(id),
  provider text not null,
  label text not null default '',
  base_url text,
  secret text not null,
  last4 text not null,
  models jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index if not exists user_keys_user_idx on user_keys(user_id);
create table if not exists agent_tokens (
  id text primary key,
  user_id text not null references users(id),
  token_hash text not null unique,
  host text,
  sources jsonb not null default '[]',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
create index if not exists agent_tokens_user_idx on agent_tokens(user_id);
create table if not exists signup_codes (
  code text primary key,
  note text,
  max_uses integer not null default 1,
  uses integer not null default 0,
  created_by text references users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
alter table users add column if not exists signup_code text;
`

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null))
const toTask = (r: any): Task => ({ ...r, epoch: Number(r.epoch), reverted_at: iso(r.reverted_at), created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)! })
const toDoc = (r: any): DocumentRow => ({ ...r, source_bytes: r.source_bytes === null ? null : Number(r.source_bytes), created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)! })
const toSession = (r: any): SessionRow => ({ ...r, revoked_at: iso(r.revoked_at), created_at: iso(r.created_at)! })
const toProject = (r: any): ProjectRow => ({ ...r, created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)!, deleted_at: iso(r.deleted_at ?? null) })
const toProposal = ({ seq: _seq, ...r }: any): Proposal => ({ ...r, decided_by_name: r.decided_by_name ?? null, decided_at: iso(r.decided_at), created_at: iso(r.created_at)! })
const toInvite = (r: any): Invite => ({
  id: r.id, project_id: r.project_id, role: r.role, created_by: r.created_by, created_by_name: r.created_by_name ?? null,
  created_at: iso(r.created_at)!, expires_at: iso(r.expires_at)!, revoked_at: iso(r.revoked_at), uses: Number(r.uses),
})

export class PgStore implements Store {
  pool: pg.Pool
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 })
    // An idle connection that breaks (Postgres restarting: "terminating connection due to
    // administrator command") is reported here; unheard, it ends the whole server. The pool
    // drops that connection and opens a new one when it is next needed.
    this.pool.on('error', (err) => console.error(JSON.stringify({ t: new Date().toISOString(), msg: 'database connection lost', err: String(err?.message ?? err) })))
  }
  async init() {
    // Schema v1 (M0) used different tables; a dev database from M0 must be reset.
    const old = await this.pool.query(`select 1 from information_schema.columns where table_name = 'tasks' and column_name = 'actor_client'`)
    if (old.rowCount) throw new Error('database has the M0 schema; reset it (scripts/run.sh down --db && docker volume rm inktrace_inktrace-pg)')
    await this.pool.query(SCHEMA)
    await this.pool.query(MIGRATE)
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
    const cur = await this.pool.query(`select id, name from users where name = $1 and login is null limit 1`, [name])
    if (cur.rows[0]) return cur.rows[0]
    const r = await this.pool.query(`insert into users(id, name) values ($1, $2) returning id, name`, [randomUUID(), name])
    return r.rows[0]
  }
  private toAccount(r: any): Account {
    return { ...r, face_enrolled_at: iso(r.face_enrolled_at), created_at: iso(r.created_at)! }
  }
  async createAccount(a: { id: string; login: string; name: string; email: string | null; password_hash: string; signup_code?: string | null }) {
    try {
      const r = await this.pool.query(`insert into users(id, name, login, email, password_hash, signup_code) values ($1,$2,$3,$4,$5,$6) returning *`, [a.id, a.name, a.login, a.email, a.password_hash, a.signup_code ?? null])
      return this.toAccount(r.rows[0])
    } catch (err: any) {
      if (err?.code === '23505') return null
      throw err
    }
  }
  async getAccount(id: string) {
    const r = await this.pool.query(`select * from users where id = $1`, [id])
    return r.rows[0] ? this.toAccount(r.rows[0]) : null
  }
  async getAccountByLogin(login: string) {
    const r = await this.pool.query(`select * from users where login = $1 or email = $1 limit 1`, [login])
    return r.rows[0] ? this.toAccount(r.rows[0]) : null
  }
  async countAccounts() {
    return Number((await this.pool.query(`select count(*) as n from users where password_hash is not null`)).rows[0].n)
  }
  async firstAccountId() {
    return (await this.pool.query(`select id from users where password_hash is not null order by created_at, id limit 1`)).rows[0]?.id ?? null
  }
  async setPassword(id: string, hash: string) {
    await this.pool.query(`update users set password_hash = $2 where id = $1`, [id, hash])
  }
  async setFace(id: string, f: { embedding: number[]; photo: string }) {
    await this.pool.query(`update users set face_embedding = $2, face_photo = $3, face_enrolled_at = now() where id = $1`, [id, JSON.stringify(f.embedding), f.photo])
  }
  async createAuthSession(s: { id: string; user_id: string; expires_at: string }) {
    await this.pool.query(`insert into auth_sessions(id, user_id, expires_at) values ($1,$2,$3)`, [s.id, s.user_id, s.expires_at])
  }
  async getAuthSession(id: string) {
    const r = await this.pool.query(`select * from auth_sessions where id = $1`, [id])
    const x = r.rows[0]
    return x ? { ...x, created_at: iso(x.created_at)!, expires_at: iso(x.expires_at)!, revoked_at: iso(x.revoked_at) } : null
  }
  async revokeAuthSession(id: string) {
    await this.pool.query(`update auth_sessions set revoked_at = now() where id = $1 and revoked_at is null`, [id])
  }
  async addMember(m: { project_id: string; user_id: string; role: Role; added_by: string | null }) {
    await this.pool.query(
      `insert into project_members(project_id, user_id, role, added_by) values ($1,$2,$3,$4) on conflict (project_id, user_id) do update set role = excluded.role`,
      [m.project_id, m.user_id, m.role, m.added_by],
    )
  }
  async removeMember(projectId: string, userId: string) {
    await this.pool.query(`delete from project_members where project_id = $1 and user_id = $2`, [projectId, userId])
  }
  async getRole(projectId: string, userId: string) {
    const r = await this.pool.query(`select role from project_members where project_id = $1 and user_id = $2`, [projectId, userId])
    return (r.rows[0]?.role as Role) ?? null
  }
  async listMembers(projectId: string) {
    const r = await this.pool.query(
      `select m.project_id, m.user_id, m.role, m.added_by, m.added_at, u.name, u.login from project_members m join users u on u.id = m.user_id where m.project_id = $1 order by m.added_at`,
      [projectId],
    )
    return r.rows.map((x) => ({ ...x, added_at: iso(x.added_at)! }) as Member)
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
  async listProjects(userId?: string, opts: { deleted?: boolean } = {}): Promise<ProjectListItem[]> {
    const r = await this.pool.query(
      `
      select p.*, u.name as owner_name, m.role,
             (select count(*) from documents d where d.project_id = p.id)::int as documents,
             (select d.id from documents d where d.project_id = p.id order by d.created_at limit 1) as main_doc_id
        from projects p left join users u on u.id = p.owner_id
        left join project_members m on m.project_id = p.id and m.user_id = $1
       where ($1::text is null or m.user_id is not null) and (p.deleted_at is not null) = $2
       order by p.updated_at desc limit 500`,
      [userId ?? null, !!opts.deleted],
    )
    return r.rows.map((x) => ({ ...toProject(x), role: x.role ?? null, owner_name: x.owner_name, documents: Number(x.documents), main_doc_id: x.main_doc_id }))
  }
  async touchProject(id: string) {
    await this.pool.query(`update projects set updated_at = now() where id = $1`, [id])
  }
  async setProjectDeleted(id: string, by: string | null) {
    await this.pool.query(`update projects set deleted_at = case when $2::text is null then null else now() end, deleted_by = $2 where id = $1`, [id, by])
  }
  async createInvite(i: { id: string; project_id: string; token_hash: string; role: Role; created_by: string; expires_at: string }) {
    const r = await this.pool.query(
      `insert into project_invites(id, project_id, token_hash, role, created_by, expires_at) values ($1,$2,$3,$4,$5,$6)
       returning *, (select name from users where id = $5) as created_by_name`,
      [i.id, i.project_id, i.token_hash, i.role, i.created_by, i.expires_at],
    )
    return toInvite(r.rows[0])
  }
  async findInvite(tokenHash: string) {
    const r = await this.pool.query(`select i.*, u.name as created_by_name from project_invites i left join users u on u.id = i.created_by where i.token_hash = $1`, [tokenHash])
    return r.rows[0] ? toInvite(r.rows[0]) : null
  }
  async listInvites(projectId: string) {
    const r = await this.pool.query(
      `select i.*, u.name as created_by_name from project_invites i left join users u on u.id = i.created_by
        where i.project_id = $1 and i.revoked_at is null and i.expires_at > now() order by i.created_at desc`,
      [projectId],
    )
    return r.rows.map(toInvite)
  }
  async revokeInvite(projectId: string, id: string) {
    await this.pool.query(`update project_invites set revoked_at = now() where id = $1 and project_id = $2 and revoked_at is null`, [id, projectId])
  }
  async countInviteUse(id: string) {
    await this.pool.query(`update project_invites set uses = uses + 1 where id = $1`, [id])
  }
  async createSignupCodes(codes: Array<{ code: string; note: string | null; max_uses: number; created_by: string; expires_at: string | null }>) {
    for (const c of codes)
      await this.pool.query(`insert into signup_codes(code, note, max_uses, created_by, expires_at) values ($1,$2,$3,$4,$5)`, [c.code, c.note, c.max_uses, c.created_by, c.expires_at])
  }
  async listSignupCodes(): Promise<SignupCode[]> {
    const r = await this.pool.query(
      `select c.*, coalesce(json_agg(json_build_object('id', u.id, 'name', u.name, 'login', u.login) order by u.created_at) filter (where u.id is not null), '[]') as used_by
         from signup_codes c left join users u on u.signup_code = c.code
        group by c.code order by c.created_at desc, c.code limit 1000`,
    )
    return r.rows.map((x) => ({ ...x, max_uses: Number(x.max_uses), uses: Number(x.uses), created_at: iso(x.created_at)!, expires_at: iso(x.expires_at), revoked_at: iso(x.revoked_at) }))
  }
  async claimSignupCode(code: string) {
    const r = await this.pool.query(
      `update signup_codes set uses = uses + 1 where code = $1 and revoked_at is null and (expires_at is null or expires_at > now()) and uses < max_uses returning code`,
      [code],
    )
    return !!r.rowCount
  }
  async releaseSignupCode(code: string) {
    await this.pool.query(`update signup_codes set uses = uses - 1 where code = $1 and uses > 0`, [code])
  }
  async revokeSignupCode(code: string) {
    await this.pool.query(`update signup_codes set revoked_at = now() where code = $1 and revoked_at is null`, [code])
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
  async setDocumentGithub(id: string, link: GithubLink | null) {
    await this.pool.query(`update documents set github = $2 where id = $1`, [id, link ? JSON.stringify(link) : null])
  }
  async setUserGithub(g: Omit<UserGithub, 'created_at'>) {
    await this.pool.query(
      `insert into user_github(user_id, secret, login, gh_id, name) values ($1,$2,$3,$4,$5)
       on conflict (user_id) do update set secret = excluded.secret, login = excluded.login, gh_id = excluded.gh_id, name = excluded.name, created_at = now()`,
      [g.user_id, g.secret, g.login, g.gh_id, g.name],
    )
  }
  async getUserGithub(userId: string) {
    const r = await this.pool.query(`select * from user_github where user_id = $1`, [userId])
    const x = r.rows[0]
    return x ? ({ ...x, gh_id: Number(x.gh_id), created_at: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at } as UserGithub) : null
  }
  async deleteUserGithub(userId: string) {
    await this.pool.query(`delete from user_github where user_id = $1`, [userId])
  }
  async setDocumentAgent(id: string, model: string | null, effort: string | null) {
    await this.pool.query(`update documents set agent_model = $2, agent_effort = $3 where id = $1`, [id, model, effort])
  }

  async createSession(s: Omit<SessionRow, 'created_at' | 'revoked_at'>) {
    const r = await this.pool.query(
      `insert into sessions(id, doc_id, kind, user_id, task_id, op_id, readonly) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [s.id, s.doc_id, s.kind, s.user_id, s.task_id, s.op_id, !!s.readonly],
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
  async listTasksByUser(userId: string, opts: { since?: string; limit?: number } = {}) {
    const r = await this.pool.query(
      `select * from tasks where created_by = $1 and ($2::timestamptz is null or updated_at >= $2) order by created_at desc limit $3`,
      [userId, opts.since ?? null, opts.limit ?? 300],
    )
    return r.rows.map(toTask)
  }
  async beatTask(id: string) {
    const r = await this.pool.query(`update tasks set updated_at = now() where id = $1 returning *`, [id])
    return r.rows[0] ? toTask(r.rows[0]) : null
  }
  async claimTask(filter: { local?: boolean; userId?: string; staleMs?: number } = {}) {
    try {
      const r = await this.pool.query(
        `update tasks set status = 'running', updated_at = now(), epoch = case when status = 'running' then epoch + 1 else epoch end
          where id = (
            select t.id from tasks t
             where (t.status = 'queued' or (t.status = 'running' and t.updated_at < now() - $2::int * interval '1 millisecond'))
               and coalesce(t.params->>'source', '') ${filter.local ? "= 'local'" : "<> 'local'"}
               and ($1::text is null or t.created_by = $1)
               and (t.status = 'running' or case when t.doc_id is null
                     then not exists (select 1 from tasks r where r.doc_id is null and r.created_by = t.created_by and r.status = 'running')
                     else not exists (select 1 from tasks r where r.doc_id = t.doc_id and r.status = 'running') end)
             order by t.created_at
             for update skip locked
             limit 1)
          returning *`,
        [filter.userId ?? null, Math.round(filter.staleMs ?? 180_000)],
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
      vals.push(k === 'progress' || k === 'report' || k === 'revert_report' || k === 'state' ? JSON.stringify(v) : v)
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

  async addChat(m: Pick<ChatMessage, 'id' | 'doc_id' | 'owner' | 'role' | 'user_id' | 'text' | 'task_id'> & { i18n?: ChatMessage['i18n']; data?: ChatMessage['data'] }) {
    await this.pool.query(`insert into chat_messages(id, doc_id, owner, role, user_id, text, i18n, task_id, data) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
      m.id,
      m.doc_id,
      m.owner,
      m.role,
      m.user_id,
      m.text,
      m.i18n ? JSON.stringify(m.i18n) : null,
      m.task_id,
      m.data ? JSON.stringify(m.data) : null,
    ])
    return (await this.getChat(m.id))!
  }
  async getChat(id: string) {
    const r = await this.pool.query(`select c.id, c.doc_id, c.owner, c.role, c.user_id, u.name as user_name, c.text, c.i18n, c.task_id, c.data, c.created_at from chat_messages c left join users u on u.id = c.user_id where c.id = $1`, [id])
    return r.rows[0] ? ({ ...r.rows[0], created_at: iso(r.rows[0].created_at)! } as ChatMessage) : null
  }
  async setChatData(id: string, data: ChatMessage['data']) {
    await this.pool.query(`update chat_messages set data = $2 where id = $1`, [id, data ? JSON.stringify(data) : null])
  }
  async addHome(m: Pick<HomeMessage, 'id' | 'user_id' | 'role' | 'text' | 'task_id'> & { i18n?: HomeMessage['i18n']; data?: HomeMessage['data'] }) {
    const r = await this.pool.query(`insert into home_messages(id, user_id, role, text, i18n, data, task_id) values ($1,$2,$3,$4,$5,$6,$7) returning *`, [
      m.id,
      m.user_id,
      m.role,
      m.text,
      m.i18n ? JSON.stringify(m.i18n) : null,
      m.data ? JSON.stringify(m.data) : null,
      m.task_id,
    ])
    const { seq: _seq, ...x } = r.rows[0]
    return { ...x, created_at: iso(x.created_at)! } as HomeMessage
  }
  async listHome(userId: string, limit = 200) {
    const r = await this.pool.query(`select * from (select * from home_messages where user_id = $1 order by seq desc limit $2) x order by seq`, [userId, limit])
    return r.rows.map(({ seq: _seq, ...x }) => ({ ...x, created_at: iso(x.created_at)! }) as HomeMessage)
  }
  async setHomeData(id: string, data: HomeMessage['data']) {
    await this.pool.query(`update home_messages set data = $2 where id = $1`, [id, data ? JSON.stringify(data) : null])
  }
  async listMemories(userId: string) {
    const r = await this.pool.query(`select * from user_memories where user_id = $1 order by created_at, id`, [userId])
    return r.rows.map((x) => ({ ...x, created_at: iso(x.created_at)! }) as Memory)
  }
  async addMemory(m: Omit<Memory, 'created_at'>) {
    const r = await this.pool.query(`insert into user_memories(id, user_id, text, source, doc_id) values ($1,$2,$3,$4,$5) returning *`, [m.id, m.user_id, m.text, m.source, m.doc_id])
    return { ...r.rows[0], created_at: iso(r.rows[0].created_at)! } as Memory
  }
  async deleteMemory(userId: string, id: string) {
    await this.pool.query(`delete from user_memories where user_id = $1 and id = $2`, [userId, id])
  }
  async addSignature(s: Omit<SignatureRow, 'created_at' | 'removed_at'>) {
    await this.pool.query(
      `insert into signatures(id, doc_id, event, ref_id, user_id, user_name, user_login, spot_id, label, kind, path, sha256, photo_sha256, photo_path, face_score,
         doc_sha256, revision, signed_at, ip, user_agent, prev_hash, record_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [s.id, s.doc_id, s.event, s.ref_id, s.user_id, s.user_name, s.user_login, s.spot_id, s.label, s.kind, s.path, s.sha256, s.photo_sha256, s.photo_path, s.face_score,
        s.doc_sha256, s.revision, s.signed_at, s.ip, s.user_agent, s.prev_hash, s.record_hash],
    )
    return (await this.listSignatures(s.doc_id)).find((x) => x.id === s.id)!
  }
  async listSignatures(docId: string) {
    const r = await this.pool.query(`select * from signatures where doc_id = $1 order by created_at, signed_at`, [docId])
    return r.rows.map((x) => ({ ...x, revision: Number(x.revision), face_score: x.face_score === null ? null : Number(x.face_score), created_at: iso(x.created_at)!, removed_at: iso(x.removed_at) }) as SignatureRow)
  }
  async markSignatureRemoved(id: string) {
    await this.pool.query(`update signatures set removed_at = now() where id = $1`, [id])
  }
  async listChat(docId: string, owner: string, limit = 200) {
    const r = await this.pool.query(
      `select * from (select c.seq, c.id, c.doc_id, c.owner, c.role, c.user_id, u.name as user_name, c.text, c.i18n, c.task_id, c.data, c.created_at
         from chat_messages c left join users u on u.id = c.user_id where c.doc_id = $1 and c.owner = $3 order by c.seq desc limit $2) x order by seq`,
      [docId, limit, owner],
    )
    return r.rows.map(({ seq: _seq, ...x }) => ({ ...x, created_at: iso(x.created_at)! }) as ChatMessage)
  }

  private proposalQuery = `select p.*, u.name as decided_by_name from proposals p left join users u on u.id = p.decided_by`
  async addProposals(rows: NewProposal[]) {
    const out: Proposal[] = []
    for (const r of rows) {
      await this.pool.query(
        `insert into proposals(id, doc_id, task_id, group_id, file_id, path, start_rel, end_rel, before, after, why, revises) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [r.id, r.doc_id, r.task_id, r.group_id, r.file_id, r.path, r.start_rel, r.end_rel, r.before, r.after, r.why, r.revises],
      )
      out.push((await this.getProposal(r.id))!)
    }
    return out
  }
  async getProposal(id: string) {
    const r = await this.pool.query(`${this.proposalQuery} where p.id = $1`, [id])
    return r.rows[0] ? toProposal(r.rows[0]) : null
  }
  async listProposals(docId: string, opts: { taskId?: string; status?: ProposalStatus[] } = {}) {
    const r = await this.pool.query(
      `${this.proposalQuery} where p.doc_id = $1 and ($2::text is null or p.task_id = $2) and ($3::text[] is null or p.status = any($3)) order by p.seq`,
      [docId, opts.taskId ?? null, opts.status ?? null],
    )
    return r.rows.map(toProposal)
  }
  async decideProposal(id: string, patch: { status: ProposalStatus; decided_by?: string | null; comment?: string | null; op_id?: string | null }) {
    await this.pool.query(
      `update proposals set status = $2, decided_at = now(),
         decided_by = case when $3 then $4 else decided_by end,
         comment = case when $5 then $6 else comment end,
         op_id = case when $7 then $8 else op_id end
       where id = $1`,
      [id, patch.status, patch.decided_by !== undefined, patch.decided_by ?? null, patch.comment !== undefined, patch.comment ?? null, patch.op_id !== undefined, patch.op_id ?? null],
    )
    return this.getProposal(id)
  }

  private toKeyView = ({ secret: _s, ...r }: any): UserKeyView => ({ ...r, models: r.models ?? [], created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at })
  async addUserKey(k: Omit<UserKey, 'created_at'>) {
    const r = await this.pool.query(
      `insert into user_keys(id, user_id, provider, label, base_url, secret, last4, models) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [k.id, k.user_id, k.provider, k.label, k.base_url, k.secret, k.last4, JSON.stringify(k.models)],
    )
    return this.toKeyView(r.rows[0])
  }
  async listUserKeys(userId: string) {
    return (await this.pool.query(`select * from user_keys where user_id = $1 order by created_at`, [userId])).rows.map(this.toKeyView)
  }
  async getUserKey(id: string) {
    const r = await this.pool.query(`select * from user_keys where id = $1`, [id])
    return r.rows[0] ? ({ ...this.toKeyView(r.rows[0]), secret: r.rows[0].secret } as UserKey) : null
  }
  async setUserKeyModels(id: string, models: UserKey['models']) {
    await this.pool.query(`update user_keys set models = $2 where id = $1`, [id, JSON.stringify(models)])
  }
  async deleteUserKey(userId: string, id: string) {
    await this.pool.query(`delete from user_keys where id = $1 and user_id = $2`, [id, userId])
  }
  private toAgentToken = (r: any): AgentToken => {
    const iso = (v: any) => (v instanceof Date ? v.toISOString() : v ?? null)
    return { ...r, sources: r.sources ?? [], created_at: iso(r.created_at), last_seen_at: iso(r.last_seen_at), revoked_at: iso(r.revoked_at) }
  }
  async createAgentToken(t: { id: string; user_id: string; token_hash: string }) {
    await this.revokeAgentTokens(t.user_id)
    const r = await this.pool.query(`insert into agent_tokens(id, user_id, token_hash) values ($1,$2,$3) returning *`, [t.id, t.user_id, t.token_hash])
    return this.toAgentToken(r.rows[0])
  }
  async findAgentToken(tokenHash: string) {
    const r = await this.pool.query(`select * from agent_tokens where token_hash = $1`, [tokenHash])
    return r.rows[0] ? this.toAgentToken(r.rows[0]) : null
  }
  async agentTokenOf(userId: string) {
    const r = await this.pool.query(`select * from agent_tokens where user_id = $1 and revoked_at is null order by created_at desc limit 1`, [userId])
    return r.rows[0] ? this.toAgentToken(r.rows[0]) : null
  }
  async seenAgentToken(id: string, p: { host?: string | null; sources?: unknown[] }) {
    await this.pool.query(
      `update agent_tokens set last_seen_at = now(), host = case when $2 then $3 else host end, sources = case when $4 then $5::jsonb else sources end where id = $1`,
      [id, p.host !== undefined, p.host ?? null, p.sources !== undefined, JSON.stringify(p.sources ?? [])],
    )
  }
  async revokeAgentTokens(userId: string) {
    await this.pool.query(`update agent_tokens set revoked_at = now() where user_id = $1 and revoked_at is null`, [userId])
  }
}
