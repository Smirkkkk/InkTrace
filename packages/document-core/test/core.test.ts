import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  applyReplace,
  blockRuns,
  changeSetFromUpdates,
  checkReplace,
  checkUpdateAuthor,
  contributors,
  findBlock,
  listBlocks,
  revertChangeSet,
  seedBlocks,
  sentenceAt,
  textHash,
  visibleCharIds,
} from '../src'

const SYSTEM = 11
const HUMAN = 22
const AGENT = 33
const REVERT = 44

function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

function asClient<T>(doc: Y.Doc, client: number, fn: () => T, origin: unknown = null): T {
  const prev = doc.clientID
  doc.clientID = client
  try {
    let out!: T
    doc.transact(() => {
      out = fn()
    }, origin)
    return out
  } finally {
    doc.clientID = prev
  }
}

function setup(text = '我们提出一种新的方法，用于文档协作。实验表明效果显著。') {
  const server = new Y.Doc({ gc: false })
  asClient(server, SYSTEM, () => seedBlocks(server, [{ id: 'p1', text }, { id: 'p2', text: '第二段保持不变。' }]))
  const human = new Y.Doc({ gc: false })
  human.clientID = HUMAN
  sync(server, human)
  return { server, human }
}

/** Agent op on the server; returns the update it produced. */
function agentReplace(doc: Y.Doc, blockId: string, find: string, replace: string): Uint8Array {
  const blk = listBlocks(doc).find((b) => b.id === blockId)!
  const index = blk.text.indexOf(find)
  expect(index).toBeGreaterThanOrEqual(0)
  const op = {
    kind: 'replace_text' as const,
    block_id: blockId,
    expected_block_hash: blk.hash,
    index,
    length: find.length,
    expected_text: find,
    text: replace,
  }
  const pre = checkReplace(doc, op)
  expect(pre.ok).toBe(true)
  let update: Uint8Array | null = null
  const h = (u: Uint8Array) => {
    update = u
  }
  doc.on('update', h)
  asClient(doc, AGENT, () => {
    if (pre.ok) applyReplace(pre.el, pre.xt, op)
  })
  doc.off('update', h)
  return update!
}

function text(doc: Y.Doc, id: string) {
  return listBlocks(doc).find((b) => b.id === id)!.text
}

describe('model and attribution', () => {
  it('lists blocks with stable ids and hashes', () => {
    const { server } = setup()
    const blocks = listBlocks(server)
    expect(blocks.map((b) => b.id)).toEqual(['p1', 'p2'])
    expect(blocks[0].hash).toBe(textHash(blocks[0].text))
  })

  it('attributes characters to the clientID that inserted them', () => {
    const { server } = setup('原文ABC')
    agentReplace(server, 'p1', 'ABC', '新词')
    const runs = blockRuns(findBlock(server, 'p1')!.el)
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
    const t = '第一句话。第二句话！第三句'
    expect(sentenceAt(t, 6)?.text).toBe('第二句话！')
  })
})

describe('preconditions', () => {
  it('rejects a stale block hash and a stale range', () => {
    const { server } = setup('术语一和术语二')
    const blk = listBlocks(server)[0]
    const base = { kind: 'replace_text' as const, block_id: 'p1', index: 0, length: 3, expected_text: '术语一', text: 'X' }
    expect(checkReplace(server, { ...base, expected_block_hash: 'nope' })).toEqual({ ok: false, reason: 'stale_block' })
    expect(checkReplace(server, { ...base, expected_block_hash: blk.hash, expected_text: '术语二' })).toEqual({ ok: false, reason: 'stale_range' })
    expect(checkReplace(server, { ...base, block_id: 'zz', expected_block_hash: blk.hash })).toEqual({ ok: false, reason: 'target_missing' })
  })
})

describe('update authorship', () => {
  it('accepts own structs and rejects forged client ids', () => {
    const d = new Y.Doc()
    d.clientID = HUMAN
    let u!: Uint8Array
    d.on('update', (x: Uint8Array) => (u = x))
    d.getXmlFragment('prosemirror').insert(0, [new Y.XmlText('hi')])
    expect(checkUpdateAuthor(u, new Set([HUMAN]))).toEqual({ ok: true })
    expect(checkUpdateAuthor(u, new Set([AGENT]))).toEqual({ ok: false, foreign: [HUMAN] })
  })
})

describe('bounded revert', () => {
  it('restores the original and removes the agent text', () => {
    const { server } = setup('我们提出一种新的方法，用于文档协作。')
    const u = agentReplace(server, 'p1', '新的方法', '全新框架')
    expect(text(server, 'p1')).toBe('我们提出一种全新框架，用于文档协作。')
    const rep = revertChangeSet(server, changeSetFromUpdates([u]), { actorClient: REVERT })
    expect(text(server, 'p1')).toBe('我们提出一种新的方法，用于文档协作。')
    expect(rep).toMatchObject({ removedChars: 4, restoredChars: 4, interleaved: [] })
    expect(text(server, 'p2')).toBe('第二段保持不变。')
  })

  it('keeps a collaborator edit typed inside the agent text (A -> B, then C inside B)', () => {
    const { server, human } = setup('结论：方法有效。')
    const u = agentReplace(server, 'p1', '方法有效', '该方法显著有效')
    sync(server, human)
    // human types a qualifier inside the agent's text
    const xt = findBlock(human, 'p1')!.el.toArray()[0] as Y.XmlText
    const at = text(human, 'p1').indexOf('显著')
    xt.insert(at, '在小样本上')
    sync(server, human)
    expect(text(server, 'p1')).toBe('结论：该方法在小样本上显著有效。')

    const rep = revertChangeSet(server, changeSetFromUpdates([u]), { actorClient: REVERT })
    sync(server, human)
    expect(text(server, 'p1')).toBe('结论：方法有效在小样本上。')
    expect(text(human, 'p1')).toBe(text(server, 'p1'))
    expect(rep.interleaved).toEqual(['p1'])
  })

  it('does not flag two separate replacements in one block as interleaved', () => {
    const { server } = setup('甲方法与乙方法')
    const u1 = agentReplace(server, 'p1', '甲方法', '甲框架')
    const u2 = agentReplace(server, 'p1', '乙方法', '乙框架')
    const rep = revertChangeSet(server, changeSetFromUpdates([u1, u2]), { actorClient: REVERT })
    expect(text(server, 'p1')).toBe('甲方法与乙方法')
    expect(rep.interleaved).toEqual([])
  })

  it('reverts a single operation of a task and leaves the others', () => {
    const { server } = setup('甲方法与乙方法')
    agentReplace(server, 'p1', '甲方法', '甲框架')
    const u2 = agentReplace(server, 'p1', '乙方法', '乙框架')
    revertChangeSet(server, changeSetFromUpdates([u2]), { actorClient: REVERT })
    expect(text(server, 'p1')).toBe('甲框架与乙方法')
  })

  it('does not resurrect agent text a human already deleted', () => {
    const { server, human } = setup('旧词在这里')
    const u = agentReplace(server, 'p1', '旧词', '新词汇')
    sync(server, human)
    const xt = findBlock(human, 'p1')!.el.toArray()[0] as Y.XmlText
    xt.delete(0, 3) // human removes the agent's word
    sync(server, human)
    revertChangeSet(server, changeSetFromUpdates([u]), { actorClient: REVERT })
    expect(text(server, 'p1')).toBe('旧词在这里')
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
      const server = new Y.Doc({ gc: false })
      asClient(server, SYSTEM, () =>
        seedBlocks(server, [
          { id: 'a', text: '协作文档需要可追踪的修改记录。' },
          { id: 'b', text: 'agent 可以直接修改工作稿。' },
          { id: 'c', text: '撤回不能破坏他人的后续编辑。' },
        ]),
      )
      const humans = [101, 102].map((id) => {
        const d = new Y.Doc({ gc: false })
        d.clientID = id
        Y.applyUpdate(d, Y.encodeStateAsUpdate(server))
        return d
      })
      // star network with random delivery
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
          const el = pick(['a', 'b', 'c'].map((id) => findBlock(h, id)!.el))
          const xt = el.toArray()[0] as Y.XmlText
          const len = xt.length
          if (r() < 0.6 || len < 2) xt.insert(Math.floor(r() * (len + 1)), pick(['甲', '乙乙', '注', 'X']))
          else {
            const at = Math.floor(r() * (len - 1))
            xt.delete(at, 1 + Math.floor(r() * Math.min(3, len - at - 1)))
          }
        } else if (x < 0.55) {
          const blk = pick(listBlocks(server))
          if (blk.text.length >= 2) {
            const at = Math.floor(r() * (blk.text.length - 1))
            const len = 1 + Math.floor(r() * Math.min(4, blk.text.length - at - 1))
            const found = findBlock(server, blk.id)!
            asClient(server, AGENT, () => applyReplace(found.el, found.el.toArray()[0] as Y.XmlText, {
              kind: 'replace_text', block_id: blk.id, expected_block_hash: blk.hash, index: at, length: len,
              expected_text: blk.text.slice(at, at + len), text: pick(['新', '改写', 'AGENT']),
            }), 'agent')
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
      const rep = revertChangeSet(server, changeSetFromUpdates(agentUpdates), { actorClient: REVERT, origin: 'revert' })
      drain()
      const after = new Set(humanIds(server))
      for (const id of before) expect(after.has(id), `seed ${seed}: human char ${id} lost`).toBe(true)
      const agentVisible = [...visibleCharIds(server)].filter((id) => id.startsWith(AGENT + ':'))
      expect(agentVisible, `seed ${seed}`).toEqual([])
      const restored = [...visibleCharIds(server)].filter((id) => id.startsWith(REVERT + ':')).length
      expect(restored, `seed ${seed}`).toBe(rep.restoredChars)
      for (const h of humans) {
        expect(listBlocks(h).map((b) => b.text), `seed ${seed}: replicas diverged`).toEqual(listBlocks(server).map((b) => b.text))
      }
    }
  })
})
