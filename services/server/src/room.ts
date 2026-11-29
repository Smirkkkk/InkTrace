/**
 * Room node: the single write authority for one LaTeX workspace (spec v0.5).
 *
 * Writers are Yjs clients (browser editors, agent workers) connected over the
 * y-websocket protocol with a server-issued session, plus the server itself
 * (import, upload, revert) through applyAs(). The room:
 *   - binds each Yjs client id to the session that first writes with it, and
 *     refuses that id from anyone else;
 *   - refuses every write from a revoked session (stop barrier, single-use
 *     operation sessions) and closes its connections;
 *   - admits only the importing session while the room is initializing;
 *   - appends every accepted update to the log with its session, which is
 *     the boundary for attribution and for bounded revert;
 *   - remembers where people are typing, so agents step around those paragraphs.
 */
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import type { WebSocket } from 'ws'
import { checkUpdateBinding, fileIdOfText, updateClients } from '@inktrace/document-core'
import type { DocState, SessionRow, Store } from './store/types'

const MSG_SYNC = 0
const MSG_AWARENESS = 1
export const LOAD_ORIGIN = Symbol('load')

export interface ConnState {
  ws: WebSocket
  session: SessionRow
  awarenessIds: Set<number>
}

/** Transaction origin for every accepted write: who wrote it, and over which connection. */
interface SessionOrigin {
  kind: 'session'
  session: SessionRow
  conn: ConnState | null
}

interface HumanEdit {
  fileId: string
  pos: Y.RelativePosition
  at: number
  session: string
}

export interface RoomOptions {
  store: Store
  log: (msg: string, extra?: Record<string, unknown>) => void
  snapshotEvery: number
}

function send(ws: WebSocket, msg: Uint8Array) {
  if (ws.readyState === 1) ws.send(msg, (err) => err && ws.close())
}

function encode(fn: (e: encoding.Encoder) => void): Uint8Array {
  const e = encoding.createEncoder()
  fn(e)
  return encoding.toUint8Array(e)
}

export class Room {
  readonly doc = new Y.Doc({ gc: false })
  readonly awareness: awarenessProtocol.Awareness
  readonly conns = new Map<WebSocket, ConnState>()
  /** client id -> owning session id */
  readonly owners = new Map<number, string>()
  readonly revoked = new Set<string>()
  private humanEdits: HumanEdit[] = []
  readonly sessionUpdates = new Map<string, number>()
  state: DocState = 'ready'
  seq = 0
  persistedSeq = 0
  healthy = true
  lastEditAt = 0
  private chain: Promise<void> = Promise.resolve()
  private sinceSnapshot = 0
  private waiters: Array<{ session: string; resolve: (ok: boolean) => void }> = []

  private constructor(
    readonly docId: string,
    private opts: RoomOptions,
  ) {
    this.awareness = new awarenessProtocol.Awareness(this.doc)
    this.awareness.setLocalState(null)
    this.doc.on('update', this.onUpdate)
    this.awareness.on('update', this.onAwareness)
  }

  static async open(docId: string, opts: RoomOptions): Promise<Room> {
    const room = new Room(docId, opts)
    const [loaded, actors, sessions, row] = await Promise.all([
      opts.store.loadDoc(docId),
      opts.store.listActors(docId),
      opts.store.listSessions(docId),
      opts.store.getDocument(docId),
    ])
    room.state = row?.state ?? 'ready'
    for (const a of actors) room.owners.set(a.client_id, a.session_id)
    for (const s of sessions) if (s.revoked_at) room.revoked.add(s.id)
    if (loaded.snapshot) Y.applyUpdate(room.doc, loaded.snapshot, LOAD_ORIGIN)
    for (const u of loaded.updates) Y.applyUpdate(room.doc, u.update, LOAD_ORIGIN)
    room.seq = room.persistedSeq = loaded.lastSeq
    room.doc.getMap('files').observeDeep(room.onDeep)
    return room
  }

  destroy() {
    for (const st of this.conns.values()) st.ws.close(1001, 'room closed')
    this.awareness.destroy()
    this.doc.destroy()
  }

  /** Resolves once every update accepted so far is in the update log. */
  flush(): Promise<void> {
    return this.chain
  }

  private enqueue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch((err) => {
      this.healthy = false
      this.opts.log('room persistence failed; writes paused', { docId: this.docId, err: String(err) })
    })
  }

  // ------------------------------------------------------------ updates
  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === LOAD_ORIGIN) return
    const o = origin as SessionOrigin | null
    const session = o?.kind === 'session' ? o.session : null
    let actor = 0
    try {
      actor = updateClients(update)[0] ?? 0
    } catch {
      /* a malformed update would not have been applied */
    }
    const seq = ++this.seq
    this.lastEditAt = Date.now()
    const row = { seq, session_id: session?.id ?? null, actor_client: actor, update }
    this.enqueue(async () => {
      if (!this.healthy) return
      await this.opts.store.appendUpdate(this.docId, row)
      this.persistedSeq = seq
      if (++this.sinceSnapshot >= this.opts.snapshotEvery) {
        this.sinceSnapshot = 0
        await this.opts.store.saveSnapshot(this.docId, seq, Y.encodeStateAsUpdate(this.doc))
      }
    })
    if (session) {
      this.sessionUpdates.set(session.id, (this.sessionUpdates.get(session.id) ?? 0) + 1)
      this.waiters = this.waiters.filter((w) => {
        if (w.session !== session.id) return true
        w.resolve(true)
        return false
      })
    }
    const msg = encode((e) => {
      encoding.writeVarUint(e, MSG_SYNC)
      syncProtocol.writeUpdate(e, update)
    })
    for (const st of this.conns.values()) if (!(o?.conn && o.conn === st)) send(st.ws, msg)
  }

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    const changed = added.concat(updated, removed)
    if (origin && typeof origin === 'object' && 'awarenessIds' in origin) {
      const st = origin as ConnState
      added.forEach((id) => st.awarenessIds.add(id))
      removed.forEach((id) => st.awarenessIds.delete(id))
    }
    const msg = encode((e) => {
      encoding.writeVarUint(e, MSG_AWARENESS)
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed))
    })
    for (const st of this.conns.values()) send(st.ws, msg)
  }

  private onDeep = (events: Array<Y.YEvent<any>>, tr: Y.Transaction) => {
    const o = tr.origin as SessionOrigin | null
    if (!o || o.kind !== 'session' || o.session.kind !== 'human') return
    const at = Date.now()
    for (const ev of events) {
      if (!(ev.target instanceof Y.Text)) continue
      const fileId = fileIdOfText(ev.target)
      if (!fileId) continue
      let index = 0
      for (const d of ev.delta as Array<{ retain?: number; insert?: unknown; delete?: number }>) {
        if (d.retain !== undefined) {
          index += d.retain
          continue
        }
        this.humanEdits.push({ fileId, pos: Y.createRelativePositionFromTypeIndex(ev.target, index), at, session: o.session.id })
        if (typeof d.insert === 'string') index += d.insert.length
      }
    }
    if (this.humanEdits.length > 400) this.humanEdits = this.humanEdits.filter((e) => at - e.at < 60_000).slice(-200)
  }

  // ------------------------------------------------------------ connections
  addConn(st: ConnState) {
    this.conns.set(st.ws, st)
    st.ws.on('message', (data: Buffer) => {
      try {
        this.onMessage(st, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      } catch (err) {
        this.opts.log('bad message', { docId: this.docId, session: st.session.id, err: String(err) })
        st.ws.close(4400, 'bad message')
      }
    })
    st.ws.on('close', () => this.removeConn(st))
    send(st.ws, encode((e) => { encoding.writeVarUint(e, MSG_SYNC); syncProtocol.writeSyncStep1(e, this.doc) }))
    const states = this.awareness.getStates()
    if (states.size) {
      send(st.ws, encode((e) => {
        encoding.writeVarUint(e, MSG_AWARENESS)
        encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]))
      }))
    }
  }

  private removeConn(st: ConnState) {
    if (!this.conns.delete(st.ws)) return
    if (st.awarenessIds.size) awarenessProtocol.removeAwarenessStates(this.awareness, [...st.awarenessIds], null)
  }

  private reject(st: ConnState, code: number, reason: string, extra: Record<string, unknown> = {}) {
    this.opts.log('write refused', { docId: this.docId, session: st.session.id, kind: st.session.kind, reason, ...extra })
    st.ws.close(code, reason)
  }

  private onMessage(st: ConnState, msg: Uint8Array) {
    const dec = decoding.createDecoder(msg)
    const type = decoding.readVarUint(dec)
    if (type === MSG_SYNC) {
      const syncType = decoding.readVarUint(dec)
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(dec)
        send(st.ws, encode((e) => { encoding.writeVarUint(e, MSG_SYNC); syncProtocol.writeSyncStep2(e, this.doc, sv) }))
        return
      }
      if (syncType !== syncProtocol.messageYjsSyncStep2 && syncType !== syncProtocol.messageYjsUpdate) return
      const update = decoding.readVarUint8Array(dec)
      // every write is checked, including writes sent during the initial sync
      if (this.revoked.has(st.session.id)) return this.reject(st, 4403, 'session revoked')
      if (!this.healthy) return this.reject(st, 4503, 'room paused')
      if (this.state !== 'ready' && st.session.kind !== 'system') return this.reject(st, 4423, 'room initializing')
      if (st.session.readonly) {
        // viewers and signers sync but never write (their initial empty sync step is fine)
        const { structs, ds } = Y.decodeUpdate(update)
        if (structs.length || (ds as any).clients.size) return this.reject(st, 4403, 'read only')
        return
      }
      const d = checkUpdateBinding(
        update,
        st.session.id,
        (c) => this.owners.get(c) ?? null,
        (c) => {
          const o = this.owners.get(c)
          return !!o && this.revoked.has(o)
        },
      )
      if (!d.ok) return this.reject(st, 4403, d.reason, { clients: d.clients })
      for (const c of d.bind) {
        this.owners.set(c, st.session.id)
        const s = st.session
        this.enqueue(async () => {
          const ok = await this.opts.store.bindActor({ client_id: c, doc_id: this.docId, session_id: s.id, kind: s.kind, user_id: s.user_id, task_id: s.task_id })
          if (!ok) this.opts.log('client id already bound in store', { docId: this.docId, client: c })
        })
      }
      Y.applyUpdate(this.doc, update, { kind: 'session', session: st.session, conn: st } satisfies SessionOrigin)
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), st)
    }
  }

  // ------------------------------------------------------------ server-side writes
  /**
   * Write as `session` from inside the server (import, upload, revert): the
   * mutation runs on the room document under a client id bound to that
   * session, so it is logged, attributed and broadcast like any other write.
   * Synchronous, so a plan computed from the current state cannot go stale.
   */
  applyAs(session: SessionRow, mutate: (doc: Y.Doc) => void): boolean {
    if (this.revoked.has(session.id)) throw new Error('session revoked')
    if (!this.healthy) throw new Error('room paused')
    let client: number | undefined
    for (const [c, s] of this.owners) if (s === session.id) client = c
    if (client === undefined) {
      do client = Math.floor(Math.random() * 0xffffffff) + 1
      while (this.owners.has(client) || this.doc.store.clients.has(client))
      this.owners.set(client, session.id)
      const c = client
      this.enqueue(async () => {
        const ok = await this.opts.store.bindActor({ client_id: c, doc_id: this.docId, session_id: session.id, kind: session.kind, user_id: session.user_id, task_id: session.task_id })
        if (!ok) this.opts.log('client id already bound in store', { docId: this.docId, client: c })
      })
    }
    const before = this.seq
    const prev = this.doc.clientID
    this.doc.clientID = client
    try {
      this.doc.transact(() => mutate(this.doc), { kind: 'session', session, conn: null } satisfies SessionOrigin)
    } finally {
      this.doc.clientID = prev
    }
    return this.seq > before
  }

  // ------------------------------------------------------------ control
  revokeSessions(ids: string[]) {
    for (const id of ids) this.revoked.add(id)
    for (const st of this.conns.values()) if (ids.includes(st.session.id)) st.ws.close(4403, 'session revoked')
    this.waiters = this.waiters.filter((w) => {
      if (!ids.includes(w.session)) return true
      w.resolve((this.sessionUpdates.get(w.session) ?? 0) > 0)
      return false
    })
  }

  /** Resolves true once the session has written at least one update. */
  waitForSessionWrite(session: string, timeoutMs: number): Promise<boolean> {
    if ((this.sessionUpdates.get(session) ?? 0) > 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const w = { session, resolve }
      this.waiters.push(w)
      setTimeout(() => {
        if (this.waiters.includes(w)) {
          this.waiters = this.waiters.filter((x) => x !== w)
          resolve(false)
        }
      }, timeoutMs)
    })
  }

  /** Where people typed recently: fileId -> [{ offset, ago_ms }], newest first. */
  activity(windowMs = 60_000): Record<string, Array<{ offset: number; ago_ms: number }>> {
    const now = Date.now()
    const out: Record<string, Array<{ offset: number; ago_ms: number }>> = {}
    for (let i = this.humanEdits.length - 1; i >= 0; i--) {
      const e = this.humanEdits[i]
      if (now - e.at >= windowMs) break
      const abs = Y.createAbsolutePositionFromRelativePosition(e.pos, this.doc)
      if (!abs) continue
      ;(out[e.fileId] ??= []).push({ offset: abs.index, ago_ms: now - e.at })
    }
    return out
  }

  status() {
    const people = new Set<string>()
    for (const st of this.conns.values()) if (st.session.kind === 'human' && st.session.user_id) people.add(st.session.user_id)
    return { seq: this.seq, persisted_seq: this.persistedSeq, healthy: this.healthy, state: this.state, connections: this.conns.size, people: people.size }
  }
}

export class Rooms {
  private pending = new Map<string, Promise<Room>>()
  private open = new Map<string, Room>()
  constructor(private opts: RoomOptions) {}

  get(docId: string): Promise<Room> {
    const r = this.open.get(docId)
    if (r) return Promise.resolve(r)
    let p = this.pending.get(docId)
    if (!p) {
      p = Room.open(docId, this.opts).then((room) => {
        this.open.set(docId, room)
        this.pending.delete(docId)
        return room
      })
      p.catch(() => this.pending.delete(docId))
      this.pending.set(docId, p)
    }
    return p
  }

  loaded(docId: string): Room | undefined {
    return this.open.get(docId)
  }

  async closeAll() {
    for (const room of this.open.values()) {
      await room.flush()
      room.destroy()
    }
    this.open.clear()
  }
}
