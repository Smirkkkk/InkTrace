import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  MAINTENANCE_CLIENT_MIN,
  applyEditsToString,
  applyEditsToYText,
  blockRuns,
  blockTextType,
  changeSetFromUpdates,
  checkUpdateBinding,
  contributors,
  enclosingBlock,
  findBlock,
  listBlocks,
  outline,
  planRevert,
  sentenceAt,
  textHash,
  visibleCharIds,
} from '../src'

const SYSTEM = 11
const HUMAN = 22
const AGENT = 33
const REVERT = 44

/** A room with the same shape SuperDoc v2 writes (see model.ts). */
function sdRoom(blocks: Array<{ id: string; text: string; style?: string }>, client = SYSTEM, docId = 'd1') {
  const doc = new Y.Doc({ gc: false })
  doc.clientID = client
  doc.transact(() => {
    const content = doc.getMap('content')
    const story = new Y.Map()
    content.set(`${docId}::story::main:word_document.xml`, story)
    const arr = new Y.Array()
    story.set('blocks', arr)
    arr.push(
      blocks.map((b) => {
        const m = new Y.Map()
        m.set('blockId', b.id)
        m.set('blockKind', 'paragraph')
        if (b.style) m.set('styleRef', b.style)
        const t = new Y.Text()
        t.insert(0, b.text)
        m.set('text', t)
        return m
      }),
    )
    const styles = new Y.Map()
    const records = new Y.Map()
    const byId = new Y.Map()
    const h1 = new Y.Map()
    h1.set('name', 'heading 1')
    byId.set('1', h1)
    records.set('styles', byId)
    styles.set('records', records)
    content.set(`${docId}::styles::word_styles.xml`, styles)
  })
  return doc
}

function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

function replica(of: Y.Doc, client: number) {
  const d = new Y.Doc({ gc: false })
  d.clientID = client
  Y.applyUpdate(d, Y.encodeStateAsUpdate(of))
  return d
}

const yt = (doc: Y.Doc, id: string) => blockTextType(findBlock(doc, id)!.block)!
const text = (doc: Y.Doc, id: string) => yt(doc, id).toString()

/** What the agent's SDK session does to the room: one replace, under its own client id. */
function agentReplace(doc: Y.Doc, id: string, find: string, replace: string, client = AGENT): Uint8Array {
  const t = yt(doc, id)
  const at = t.toString().indexOf(find)
  expect(at).toBeGreaterThanOrEqual(0)
  let update!: Uint8Array
  const h = (u: Uint8Array) => (update = u)
  doc.on('update', h)
  const prev = doc.clientID
  doc.clientID = client
  doc.transact(() => {
    t.delete(at, find.length)
    t.insert(at, replace)
  })
  doc.clientID = prev
  doc.off('update', h)
  return update
}

function revert(doc: Y.Doc, updates: Uint8Array[]) {
  const plan = planRevert(doc, changeSetFromUpdates(updates))
  const prev = doc.clientID
  doc.clientID = REVERT
  doc.transact(() => {
    for (const b of plan.blocks) {
      expect(text(doc, b.blockId)).toBe(b.expectedText)
      applyEditsToYText(yt(doc, b.blockId), b.edits)
    }
  })
  doc.clientID = prev
  return plan
}

describe('SuperDoc room model', () => {
  it('lists blocks with ids, styles and hashes, and builds an outline from style names', () => {
    const doc = sdRoom([
      { id: '00000001', text: '摘要', style: '1' },
      { id: '00000002', text: '正文第一段。' },
    ])
    const blocks = listBlocks(doc)
    expect(blocks.map((b) => [b.id, b.style, b.text])).toEqual([
      ['00000001', '1', '摘要'],
      ['00000002', null, '正文第一段。'],
    ])
    expect(blocks[1].hash).toBe(textHash('正文第一段。'))
    expect(outline(doc)).toEqual([{ id: '00000001', level: 1, text: '摘要' }])
  })

  it('finds the block that contains a nested type', () => {
    const doc = sdRoom([{ id: 'b1', text: 'x' }])
    expect(enclosingBlock(yt(doc, 'b1'))?.get('blockId')).toBe('b1')
  })

  it('attributes characters to the client id that inserted them', () => {
    const doc = sdRoom([{ id: 'p', text: '原文ABC' }])
    agentReplace(doc, 'p', 'ABC', '新词')
    const runs = blockRuns(findBlock(doc, 'p')!.block)
    expect(runs.map((r) => [r.text, r.client])).toEqual([
      ['原文', SYSTEM],
      ['新词', AGENT],
    ])
    expect(contributors(runs, 0, 4)).toEqual([
      { client: SYSTEM, chars: 2 },
      { client: AGENT, chars: 2 },
    ])
  })

  it('finds the sentence around an offset in Chinese text', () => {
    expect(sentenceAt('第一句话。第二句话！第三句', 6)?.text).toBe('第二句话！')
  })
})

describe('client id binding', () => {
  const editFrom = (client: number) => {
    const d = new Y.Doc()
    d.clientID = client
    let u!: Uint8Array
    d.on('update', (x: Uint8Array) => (u = x))
    d.getText('t').insert(0, 'hi')
    return u
  }
  const owners = new Map<number, string>([[HUMAN, 's_alice']])
  const owner = (c: number) => owners.get(c) ?? null

  it('binds an unseen client id to the first session that writes with it', () => {
    expect(checkUpdateBinding(editFrom(777), 's_bob', owner, () => false)).toEqual({ ok: true, bind: [777] })
  })
  it('refuses a client id that belongs to another session', () => {
    expect(checkUpdateBinding(editFrom(HUMAN), 's_bob', owner, () => false)).toMatchObject({ ok: false, reason: 'foreign_client' })
    expect(checkUpdateBinding(editFrom(HUMAN), 's_alice', owner, () => false)).toEqual({ ok: true, bind: [] })
  })
  it('lets anyone write SuperDoc upkeep structs, and refuses revoked ids', () => {
    expect(checkUpdateBinding(editFrom(MAINTENANCE_CLIENT_MIN + 5), 's_bob', owner, () => false)).toEqual({ ok: true, bind: [] })
    expect(checkUpdateBinding(editFrom(HUMAN), 's_alice', owner, (c) => c === HUMAN)).toMatchObject({ ok: false, reason: 'revoked_client' })
  })
})

describe('bounded revert plan', () => {
  it('restores the original text and removes the agent text', () => {
    const doc = sdRoom([{ id: 'p', text: '我们提出一种新的方法，用于文档协作。' }, { id: 'q', text: '第二段保持不变。' }])
    const u = agentReplace(doc, 'p', '新的方法', '全新框架')
    const plan = revert(doc, [u])
    expect(text(doc, 'p')).toBe('我们提出一种新的方法，用于文档协作。')
    expect(text(doc, 'q')).toBe('第二段保持不变。')
    expect(plan).toMatchObject({ removedChars: 4, restoredChars: 4, interleaved: [] })
    expect(plan.blocks).toHaveLength(1)
  })

  it('keeps a collaborator edit typed inside the agent text (A -> B, then C inside B)', () => {
    const server = sdRoom([{ id: 'p', text: '结论：方法有效。' }])
    const u = agentReplace(server, 'p', '方法有效', '该方法显著有效')
    const human = replica(server, HUMAN)
    yt(human, 'p').insert(text(human, 'p').indexOf('显著'), '在小样本上')
    sync(server, human)
    expect(text(server, 'p')).toBe('结论：该方法在小样本上显著有效。')
    const plan = revert(server, [u])
    sync(server, human)
    expect(text(server, 'p')).toBe('结论：方法有效在小样本上。')
    expect(text(human, 'p')).toBe(text(server, 'p'))
    expect(plan.interleaved).toEqual(['p'])
  })

  it('does not flag two separate replacements in one block as interleaved', () => {
    const doc = sdRoom([{ id: 'p', text: '甲方法与乙方法' }])
    const u1 = agentReplace(doc, 'p', '甲方法', '甲框架')
    const u2 = agentReplace(doc, 'p', '乙方法', '乙框架')
    const plan = revert(doc, [u1, u2])
    expect(text(doc, 'p')).toBe('甲方法与乙方法')
    expect(plan.interleaved).toEqual([])
  })

  it('reverts one operation (one session) and leaves the rest of the task', () => {
    const doc = sdRoom([{ id: 'p', text: '甲方法与乙方法' }])
    agentReplace(doc, 'p', '甲方法', '甲框架', AGENT)
    const u2 = agentReplace(doc, 'p', '乙方法', '乙框架', AGENT + 1)
    revert(doc, [u2])
    expect(text(doc, 'p')).toBe('甲框架与乙方法')
  })

  it('does not resurrect agent text a person already deleted', () => {
    const server = sdRoom([{ id: 'p', text: '旧词在这里' }])
    const u = agentReplace(server, 'p', '旧词', '新词汇')
    const human = replica(server, HUMAN)
    yt(human, 'p').delete(0, 3)
    sync(server, human)
    revert(server, [u])
    expect(text(server, 'p')).toBe('旧词在这里')
  })

  it('expresses the plan as edits on the current text', () => {
    const doc = sdRoom([{ id: 'p', text: 'AAA旧BBB' }])
    const u = agentReplace(doc, 'p', '旧', '新新')
    const plan = planRevert(doc, changeSetFromUpdates([u]))
    const b = plan.blocks[0]
    expect(b.expectedText).toBe('AAA新新BBB')
    expect(b.edits).toEqual([{ start: 3, end: 5, text: '旧' }])
    expect(applyEditsToString(b.expectedText, b.edits)).toBe('AAA旧BBB')
  })
})

// ---------------------------------------------------------------- simulation

function rng(seed: number) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

describe('deterministic simulation: revert never removes human text', () => {
  const SEEDS = 150
  it(`holds for ${SEEDS} random interleavings`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed)
      const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]
      const server = sdRoom([
        { id: 'a', text: '协作文档需要可追踪的修改记录。' },
        { id: 'b', text: 'agent 可以直接修改工作稿。' },
        { id: 'c', text: '撤回不能破坏他人的后续编辑。' },
      ])
      const humans = [101, 102].map((id) => replica(server, id))
      const toServer: Array<{ from: number; u: Uint8Array }> = []
      const toHuman: Array<Array<Uint8Array>> = [[], []]
      humans.forEach((h, i) =>
        h.on('update', (u: Uint8Array, origin: unknown) => {
          if (origin !== 'net') toServer.push({ from: i, u })
        }),
      )
      const agentUpdates: Uint8Array[] = []
      server.on('update', (u: Uint8Array, origin: any) => {
        if (origin === 'agent') agentUpdates.push(u)
        humans.forEach((_, i) => {
          if (!(origin && origin.from === i)) toHuman[i].push(u)
        })
      })
      const deliverOne = () => {
        const options: Array<() => void> = []
        if (toServer.length) options.push(() => {
          const m = toServer.shift()!
          Y.applyUpdate(server, m.u, { from: m.from })
        })
        toHuman.forEach((q, i) => {
          if (q.length) options.push(() => Y.applyUpdate(humans[i], q.shift()!, 'net'))
        })
        if (options.length) pick(options)()
      }
      for (let step = 0; step < 60; step++) {
        const x = r()
        if (x < 0.35) {
          const h = pick(humans)
          const t = yt(h, pick(['a', 'b', 'c']))
          const len = t.length
          if (r() < 0.6 || len < 2) t.insert(Math.floor(r() * (len + 1)), pick(['甲', '乙乙', '注', 'X']))
          else {
            const at = Math.floor(r() * (len - 1))
            t.delete(at, 1 + Math.floor(r() * Math.min(3, len - at - 1)))
          }
        } else if (x < 0.55) {
          const id = pick(['a', 'b', 'c'])
          const t = yt(server, id)
          const len = t.length
          if (len >= 2) {
            const at = Math.floor(r() * (len - 1))
            const n = 1 + Math.floor(r() * Math.min(4, len - at - 1))
            const prev = server.clientID
            server.clientID = AGENT
            server.transact(() => {
              t.delete(at, n)
              t.insert(at, pick(['新', '改写', 'AGENT']))
            }, 'agent')
            server.clientID = prev
          }
        } else {
          deliverOne()
        }
      }
      const drain = () => {
        let guard = 0
        while ((toServer.length || toHuman.some((q) => q.length)) && guard++ < 10000) deliverOne()
      }
      drain()
      const humanIds = (doc: Y.Doc) => [...visibleCharIds(doc)].filter((id) => id.startsWith('101:') || id.startsWith('102:'))
      const before = new Set(humanIds(server))
      const plan = planRevert(server, changeSetFromUpdates(agentUpdates))
      const prev = server.clientID
      server.clientID = REVERT
      server.transact(() => {
        for (const b of plan.blocks) applyEditsToYText(yt(server, b.blockId), b.edits)
      }, 'revert')
      server.clientID = prev
      drain()
      const after = new Set(humanIds(server))
      for (const id of before) expect(after.has(id), `seed ${seed}: human char ${id} lost`).toBe(true)
      const agentVisible = [...visibleCharIds(server)].filter((id) => id.startsWith(AGENT + ':'))
      expect(agentVisible, `seed ${seed}`).toEqual([])
      const restored = [...visibleCharIds(server)].filter((id) => id.startsWith(REVERT + ':')).length
      expect(restored, `seed ${seed}`).toBe(plan.restoredChars)
      for (const h of humans) {
        expect(listBlocks(h).map((b) => b.text), `seed ${seed}: replicas diverged`).toEqual(listBlocks(server).map((b) => b.text))
      }
    }
  })
})
