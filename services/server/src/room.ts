/**
 * Room node: the single authority for one document (spec v0.4, 可水平扩展的服务端拓扑).
 *
 * - speaks the y-websocket sync/awareness protocol to browsers;
 * - accepts an update only if every new struct uses the clientID the server
 *   assigned to that connection;
 * - appends every accepted update to the update log with its actor;
 * - executes agent operations synchronously (precondition check + write in
 *   one transaction), so nothing can interleave between check and write;
 * - holds the task epochs that act as the stop barrier.
 */
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import type { WebSocket } from 'ws'
import {
  applyReplace,
  blockId,
  checkReplace,
  checkUpdateAuthor,
  getFragment,
  insertedRanges,
  revertChangeSet,
  type ChangeSet,
  type OpRequest,
  type Receipt,
  type RevertReport,
} from '@inktrace/document-core'
import type { Store, TaskStatus } from './store/types'

const MSG_SYNC = 0
const MSG_AWARENESS = 1
export const LOAD_ORIGIN = Symbol('load')

export interface ConnState {
  ws: WebSocket
  sessionId: string
  userId: string
  clientId: number
  awarenessIds: Set<number>
}

export type Origin =
  | { kind: 'session'; conn: ConnState; actor: number }
  | { kind: 'actor'; actor: number; opId?: string | null; taskId?: string | null }

export interface RoomOptions {
  store: Store
  log: (msg: string, extra?: Record<string, unknown>) => void
  activeEditMs: number
  snapshotEvery: number
}

export interface RoomTask {
  epoch: number
  status: TaskStatus
  actor: number
}

function send(ws: WebSocket, msg: Uint8Array) {
  if (ws.readyState === 1) ws.send(msg, (err) => err && ws.close())
}

function encode(fn: (e: encoding.Encoder) => void): Uint8Array {
  const e = encoding.createEncoder()
  fn(e)
  return encoding.toUint8Array(e)
}

function topBlock(t: any, frag: Y.XmlFragment): Y.XmlElement | null {
  let cur = t
  while (cur && cur._item && cur._item.parent !== frag) cur = cur._item.parent
  return cur && cur._item && cur._item.parent === frag && cur instanceof Y.XmlElement ? cur : null
}

/** Receipt reasons that are worth retrying with the same op_id. */
const TRANSIENT = new Set(['active_editing', 'persistence_unhealthy'])

export class Room {
  readonly doc = new Y.Doc({ gc: false })
  readonly awareness: awarenessProtocol.Awareness
  readonly conns = new Map<WebSocket, ConnState>()
  readonly lastHumanEdit = new Map<string, { at: number; actor: number }>()
  readonly tasks = new Map<string, RoomTask>()
  readonly receipts = new Map<string, Receipt>()
  seq = 0
  persistedSeq = 0
  healthy = true
  private chain: Promise<void> = Promise.resolve()
  private sinceSnapshot = 0
  private capture: Uint8Array[] | null = null

  private constructor(
    readonly docId: string,
    private opts: RoomOptions,
  ) {
    this.awareness = new awarenessProtocol.Awareness(this.doc)
    this.awareness.setLocalState(null)
    this.doc.on('update', this.onUpdate)
    this.awareness.on('update', this.onAwareness)
    getFragment(this.doc).observeDeep(this.onDeep)
  }

  static async open(docId: string, opts: RoomOptions): Promise<Room> {
    const room = new Room(docId, opts)
    const st = await opts.store.loadDocState(docId)
    if (st.snapshot) Y.applyUpdate(room.doc, st.snapshot, LOAD_ORIGIN)
    for (const u of st.updates) Y.applyUpdate(room.doc, u.update, LOAD_ORIGIN)
    room.seq = room.persistedSeq = st.lastSeq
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

  // ------------------------------------------------------------ updates
  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === LOAD_ORIGIN) return
    const o = origin as Origin | null
    if (this.capture) this.capture.push(update)
    const seq = ++this.seq
    const row = {
      seq,
      update,
      actor: o?.actor ?? 0,
      op_id: o?.kind === 'actor' ? o.opId ?? null : null,
      task_id: o?.kind === 'actor' ? o.taskId ?? null : null,
    }
    this.chain = this.chain.then(async () => {
      if (!this.healthy) return
      try {
        await this.opts.store.appendUpdate(this.docId, row)
        this.persistedSeq = seq
        if (++this.sinceSnapshot >= this.opts.snapshotEvery) {
          this.sinceSnapshot = 0
          await this.opts.store.saveSnapshot(this.docId, seq, Y.encodeStateAsUpdate(this.doc))
        }
      } catch (err) {
        // A gap in the log: stop accepting agent writes until repaired.
        this.healthy = false
        this.opts.log('update log write failed; agent writes paused', { docId: this.docId, seq, err: String(err) })
      }
    })
    const msg = encode((e) => {
      encoding.writeVarUint(e, MSG_SYNC)
      syncProtocol.writeUpdate(e, update)
    })
    for (const st of this.conns.values()) {
      if (!(o?.kind === 'session' && o.conn === st)) send(st.ws, msg)
    }
  }

  private onAwareness = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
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

  /** Remember which blocks people are typing in, so the agent can step around them. */
  private onDeep = (events: Array<Y.YEvent<any>>, tr: Y.Transaction) => {
    const o = tr.origin as Origin | null
    if (!o || (o as any).kind !== 'session') return
    const frag = getFragment(this.doc)
    const at = Date.now()
    for (const ev of events) {
      const el = topBlock(ev.target, frag)
      if (el) {
        const id = blockId(el)
        if (id) this.lastHumanEdit.set(id, { at, actor: o.actor })
      }
    }
  }

  // ------------------------------------------------------------ connections
  addConn(st: ConnState) {
    this.conns.set(st.ws, st)
    st.ws.on('message', (data: Buffer) => {
      try {
        this.onMessage(st, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      } catch (err) {
        this.opts.log('bad message', { docId: this.docId, session: st.sessionId, err: String(err) })
        st.ws.close(4400, 'bad message')
      }
    })
    st.ws.on('close', () => this.removeConn(st))
    send(
      st.ws,
      encode((e) => {
        encoding.writeVarUint(e, MSG_SYNC)
        syncProtocol.writeSyncStep1(e, this.doc)
      }),
    )
    const states = this.awareness.getStates()
    if (states.size) {
      send(
        st.ws,
        encode((e) => {
          encoding.writeVarUint(e, MSG_AWARENESS)
          encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]))
        }),
      )
    }
  }

  private removeConn(st: ConnState) {
    if (!this.conns.delete(st.ws)) return
    if (st.awarenessIds.size) awarenessProtocol.removeAwarenessStates(this.awareness, [...st.awarenessIds], null)
  }

  private onMessage(st: ConnState, msg: Uint8Array) {
    const dec = decoding.createDecoder(msg)
    const type = decoding.readVarUint(dec)
    if (type === MSG_SYNC) {
      const syncType = decoding.readVarUint(dec)
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(dec)
        send(
          st.ws,
          encode((e) => {
            encoding.writeVarUint(e, MSG_SYNC)
            syncProtocol.writeSyncStep2(e, this.doc, sv)
          }),
        )
      } else if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
        const update = decoding.readVarUint8Array(dec)
        const check = checkUpdateAuthor(update, new Set([st.clientId]))
        if (!check.ok) {
          this.opts.log('rejected update with foreign client id', { docId: this.docId, session: st.sessionId, foreign: check.foreign })
          st.ws.close(4403, 'foreign client id')
          return
        }
        Y.applyUpdate(this.doc, update, { kind: 'session', conn: st, actor: st.clientId } satisfies Origin)
      }
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), st)
    }
  }

  // ------------------------------------------------------------ server-authored writes
  transactAs<T>(actor: number, origin: Origin, fn: () => T): T {
    const prev = this.doc.clientID
    this.doc.clientID = actor
    try {
      let out!: T
      this.doc.transact(() => {
        out = fn()
      }, origin)
      return out
    } finally {
      this.doc.clientID = prev
    }
  }

  /**
   * The controlled write entry point. Synchronous on purpose: the room is the
   * serial executor, so check-then-write cannot race with other updates.
   */
  applyOp(req: OpRequest): Receipt {
    const prior = this.receipts.get(req.op_id)
    if (prior) return prior
    const base = { op_id: req.op_id, doc_id: this.docId, task_id: req.task_id, at: new Date().toISOString() }
    const done = (r: Receipt): Receipt => {
      if (!(r.reason && TRANSIENT.has(r.reason))) this.receipts.set(r.op_id, r)
      return r
    }
    if (!this.healthy) return done({ ...base, status: 'denied', reason: 'persistence_unhealthy' })
    const task = this.tasks.get(req.task_id)
    if (!task) return done({ ...base, status: 'denied', reason: 'unknown_task' })
    if (req.task_epoch !== task.epoch) return done({ ...base, status: 'denied', reason: 'stale_epoch' })
    if (task.status !== 'running') return done({ ...base, status: 'denied', reason: 'task_not_running' })
    const op = req.op
    if (!op || op.kind !== 'replace_text') return done({ ...base, status: 'unsupported', reason: 'unknown_op_kind' })
    const pre = checkReplace(this.doc, op)
    if (!pre.ok) return done({ ...base, status: 'conflict', reason: pre.reason, block_id: op.block_id })
    const recent = this.lastHumanEdit.get(op.block_id)
    const age = recent ? Date.now() - recent.at : Infinity
    if (age < this.opts.activeEditMs) {
      return done({ ...base, status: 'conflict', reason: 'active_editing', block_id: op.block_id, retry_after_ms: this.opts.activeEditMs - age })
    }
    if (op.length === 0 && !op.text) return done({ ...base, status: 'no_op', block_id: op.block_id })
    let captured: Uint8Array[] = []
    this.capture = []
    try {
      this.transactAs(task.actor, { kind: 'actor', actor: task.actor, opId: req.op_id, taskId: req.task_id }, () =>
        applyReplace(pre.el, pre.xt, op),
      )
    } catch (err) {
      return done({ ...base, status: 'failed', reason: String(err), block_id: op.block_id })
    } finally {
      captured = this.capture ?? []
      this.capture = null
    }
    const inserted = captured.flatMap((u) => insertedRanges(u))
    return done({ ...base, status: 'applied', block_id: op.block_id, revision: this.seq, inserted })
  }

  /** Synchronously stop a task: later operations with the old epoch are refused. */
  stopTask(taskId: string, fallback: RoomTask): RoomTask {
    const cur = this.tasks.get(taskId) ?? fallback
    const next: RoomTask = { ...cur, epoch: cur.epoch + 1, status: 'cancelled' }
    this.tasks.set(taskId, next)
    return next
  }

  revert(cs: ChangeSet, actor: number, taskId: string | null): RevertReport {
    return revertChangeSet(this.doc, cs, { actorClient: actor, origin: { kind: 'actor', actor, taskId } satisfies Origin })
  }

  status() {
    return { seq: this.seq, persisted_seq: this.persistedSeq, healthy: this.healthy, connections: this.conns.size }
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
