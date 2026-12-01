/**
 * Accounts, project permissions, face-checked signing and the signing evidence chain.
 * Uses a deterministic stand-in for the face model (same photo -> same embedding);
 * the real OpenCV pipeline is tested in face.test.ts when it is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import WebSocket from 'ws'
import * as encoding from 'lib0/encoding'
import * as Y from 'yjs'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'
import type { FaceVerifier } from '../src/face'

const stubFace: FaceVerifier = {
  async analyze(img) {
    const h = createHash('sha256').update(img).digest()
    if (h[0] === 0) return { width: 640, height: 480, faces: [] }
    return { width: 640, height: 480, faces: [{ box: [200, 120, 220, 260], score: 0.97 }], embedding: Array.from({ length: 128 }, (_, i) => (h[i % 32] - 128) / 128), sharpness: 60, brightness: 120 }
  },
}

/** A PNG of random pixels: a stand-in for a camera photo, unique per call. */
function photo(): string {
  const w = 40
  const h = 40
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), randomBytes(w * 4)])))
  const crc = (b: Buffer) => {
    let c = ~0
    for (const x of b) {
      c ^= x
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  }
  const chunk = (t: string, d: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(d.length)
    const td = Buffer.concat([Buffer.from(t), d])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 6, 0, 0, 0], 8)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return 'data:image/png;base64,' + png.toString('base64')
}

let app: ReturnType<typeof createApp>
let store: MemoryStore
let base = ''

beforeAll(async () => {
  store = new MemoryStore()
  app = createApp(store, { secret: 'acc', workerToken: 'w', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-acc-')), assetsDir: path.join(__dirname, '../assets'), face: stubFace, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})
afterAll(async () => {
  await app.close()
})

async function call(p: string, body?: unknown, token?: string, lang = 'zh-CN') {
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': lang, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, json: await r.json() }
}
async function ok(p: string, body?: unknown, token?: string) {
  const r = await call(p, body, token)
  if (r.status !== 200) throw new Error(`${p}: ${r.status} ${r.json.error}`)
  return r.json
}
const register = async (login: string, name: string, password = 'secret123') => (await ok('/v1/auth/register', { login, name, password })).token as string

describe('accounts', () => {
  it('registers, logs in, rejects bad passwords and logs out', async () => {
    const t = await register('linan', '李安')
    expect((await ok('/v1/me', undefined, t)).name).toBe('李安')
    expect((await call('/v1/auth/register', { login: 'linan', name: 'x', password: 'secret123' })).status).toBe(409)
    expect((await call('/v1/auth/register', { login: 'weak', name: 'x', password: 'short' })).json.error).toMatch(/至少 8 位/)
    // the same refusal in the reader's language, with a stable code
    const en = await call('/v1/auth/register', { login: 'weak', name: 'x', password: 'short' }, undefined, 'en-US,en;q=0.9')
    expect(en.json.error).toMatch(/8 characters/)
    const ja = await call('/v1/auth/register', { login: 'weak', name: 'x', password: 'short' }, undefined, 'ja')
    expect(ja.json.code).toBe(en.json.code)
    expect(ja.json.error).not.toBe(en.json.error)
    expect((await call('/v1/auth/register?lang=ar', { login: 'weak', name: 'x', password: 'short' })).json.error).toMatch(/[\u0600-\u06ff]/)
    expect((await call('/v1/auth/login', { login: 'linan', password: 'wrong-pass1' })).status).toBe(401)
    const t2 = (await ok('/v1/auth/login', { login: 'linan', password: 'secret123' })).token
    await ok('/v1/auth/logout', {}, t2)
    expect((await call('/v1/me', undefined, t2)).status).toBe(401)
    expect((await call('/v1/me', undefined, t)).status).toBe(200) // other sessions stay valid
  })

  it('locks an account after repeated failures', async () => {
    await register('guess', '测试')
    for (let i = 0; i < 5; i++) await call('/v1/auth/login', { login: 'guess', password: 'nope' + i })
    expect((await call('/v1/auth/login', { login: 'guess', password: 'secret123' })).status).toBe(429)
  })

  it('changes a password only with the old one', async () => {
    const t = await register('pwchange', '改密')
    expect((await call('/v1/me/password', { old: 'bad', password: 'newpass123' }, t)).status).toBe(403)
    await ok('/v1/me/password', { old: 'secret123', password: 'newpass123' }, t)
    await ok('/v1/auth/login', { login: 'pwchange', password: 'newpass123' })
  })

  it('has no name-only login unless enabled', async () => {
    expect((await call('/v1/dev/login', { name: 'x' })).status).toBe(404)
  })
})

describe('project permissions', () => {
  it('shows a project only to its members and enforces roles', async () => {
    const owner = await register('owner1', '甲方经办人')
    const outsider = await register('outsider', '路人')
    const viewer = await register('viewer1', '只读者')
    const { project, document } = await ok('/v1/projects', { template: 'contract' }, owner)
    expect((await ok('/v1/projects', undefined, outsider)).projects).toHaveLength(0)
    expect((await call(`/v1/docs/${document.id}/files`, undefined, outsider)).status).toBe(404)
    await ok(`/v1/projects/${project.id}/members`, { login: 'viewer1', role: 'viewer' }, owner)
    expect((await ok('/v1/projects', undefined, viewer)).projects[0].role).toBe('viewer')
    expect((await call(`/v1/docs/${document.id}/tasks`, { find: '甲方', replace: '委托方' }, viewer)).status).toBe(403)
    expect((await call(`/v1/docs/${document.id}/chat`, { text: '把甲方替换为委托方' }, viewer)).status).toBe(403)
    expect((await call(`/v1/projects/${project.id}/members`, { login: 'outsider', role: 'editor' }, viewer)).status).toBe(403)
    // a viewer's room session is read-only: a write closes the connection
    const s = await ok(`/v1/docs/${document.id}/sessions`, {}, viewer)
    expect(s.readonly).toBe(true)
    const d = new Y.Doc()
    let u!: Uint8Array
    d.on('update', (x: Uint8Array) => (u = x))
    d.getText('t').insert(0, 'x')
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/rooms/${document.id}?session=${s.session_id}&auth=${s.auth}`)
      ws.on('open', () => {
        const e = encoding.createEncoder()
        encoding.writeVarUint(e, 0)
        encoding.writeVarUint(e, 2)
        encoding.writeVarUint8Array(e, u)
        ws.send(encoding.toUint8Array(e))
      })
      ws.on('close', (c) => resolve(c))
    })
    expect(code).toBe(4403)
  })
})

describe('project names', () => {
  it('gives a new project a name none of yours has', async () => {
    const me = await register('names-me', '起名甲')
    const other = await register('names-other', '起名乙')
    const a = (await ok('/v1/projects', { template: 'blank', title: 'Paper' }, me)).project
    const b = (await ok('/v1/projects', { template: 'blank', title: 'Paper' }, me)).project
    const c = (await ok('/v1/projects', { template: 'blank', title: 'Paper' }, me)).project
    expect([a.title, b.title, c.title]).toEqual(['Paper', 'Paper (2)', 'Paper (3)'])
    // two sample projects (the default name) do not look alike either
    const s1 = (await ok('/v1/projects', {}, me)).project
    const s2 = (await ok('/v1/projects', {}, me)).project
    expect(s2.title).toBe(`${s1.title} (2)`)
    // someone else's projects are theirs: the same name is fine there
    expect((await ok('/v1/projects', { template: 'blank', title: 'Paper' }, other)).project.title).toBe('Paper')
  })
})

describe('deleting and sharing projects', () => {
  it('moves a project to the trash, closes it for everyone, and lets the owner restore it', async () => {
    const owner = await register('del-owner', '所有者甲')
    const editor = await register('del-editor', '编辑乙')
    const { project, document } = await ok('/v1/projects', { template: 'blank' }, owner)
    await ok(`/v1/projects/${project.id}/members`, { login: 'del-editor', role: 'editor' }, owner)
    expect((await call(`/v1/projects/${project.id}/delete`, {}, editor)).status).toBe(403)
    await ok(`/v1/projects/${project.id}/delete`, {}, owner)
    expect((await ok('/v1/projects', undefined, owner)).projects.map((p: any) => p.id)).not.toContain(project.id)
    expect((await ok('/v1/projects?deleted=1', undefined, owner)).projects.map((p: any) => p.id)).toContain(project.id)
    expect((await ok('/v1/projects?deleted=1', undefined, editor)).projects).toHaveLength(0)
    expect((await call(`/v1/docs/${document.id}`, undefined, editor)).status).toBe(410)
    expect((await call(`/v1/docs/${document.id}/sessions`, {}, owner)).status).toBe(410)
    expect((await call(`/v1/projects/${project.id}/restore`, {}, editor)).status).toBe(403)
    await ok(`/v1/projects/${project.id}/restore`, {}, owner)
    expect((await call(`/v1/docs/${document.id}`, undefined, editor)).status).toBe(200)
  })

  it('shares with a link that joins with its role, never lowers a role, and can be revoked', async () => {
    const owner = await register('inv-owner', '所有者丙')
    const guest = await register('inv-guest', '访客丁')
    const { project, document } = await ok('/v1/projects', { template: 'blank' }, owner)
    expect((await call(`/v1/projects/${project.id}/invites`, { role: 'owner' }, owner)).status).toBe(400)
    const link = await ok(`/v1/projects/${project.id}/invites`, { role: 'signer' }, owner)
    expect(link.path).toBe('/join/' + link.token)
    // readable before logging in, so the login page can say what it is for
    const info = await ok(`/v1/invites/${link.token}`)
    expect(info).toMatchObject({ project: { id: project.id }, role: 'signer', invited_by: '所有者丙' })
    expect((await call(`/v1/invites/${link.token}/accept`, {})).status).toBe(401)
    expect(await ok(`/v1/invites/${link.token}/accept`, {}, guest)).toEqual({ project_id: project.id, role: 'signer' })
    expect((await ok(`/v1/docs/${document.id}/sessions`, {}, guest)).readonly).toBe(true)
    // a viewer link does not downgrade the signer, and the owner stays owner
    const viewerLink = await ok(`/v1/projects/${project.id}/invites`, { role: 'viewer' }, owner)
    expect((await ok(`/v1/invites/${viewerLink.token}/accept`, {}, guest)).role).toBe('signer')
    expect((await ok(`/v1/invites/${viewerLink.token}/accept`, {}, owner)).role).toBe('owner')
    const listed = (await ok(`/v1/projects/${project.id}/invites`, undefined, owner)).invites
    expect(listed.find((i: any) => i.id === link.invite.id).uses).toBe(1)
    expect(JSON.stringify(listed)).not.toContain(link.token)
    expect((await call(`/v1/projects/${project.id}/invites`, undefined, guest)).status).toBe(403)
    await ok(`/v1/projects/${project.id}/invites/${link.invite.id}/revoke`, {}, owner)
    expect((await call(`/v1/invites/${link.token}`)).status).toBe(404)
    expect((await call('/v1/invites/not-a-real-token-at-all')).status).toBe(404)
  })

  it('lets members leave, but not the only owner', async () => {
    const owner = await register('leave-owner', '所有者戊')
    const ed = await register('leave-ed', '编辑己')
    const { project } = await ok('/v1/projects', { template: 'blank' }, owner)
    await ok(`/v1/projects/${project.id}/members`, { login: 'leave-ed', role: 'editor' }, owner)
    expect((await call(`/v1/projects/${project.id}/leave`, {}, owner)).status).toBe(400)
    await ok(`/v1/projects/${project.id}/leave`, {}, ed)
    expect((await ok('/v1/projects', undefined, ed)).projects).toHaveLength(0)
  })
})

describe('face-checked signing and the evidence chain', () => {
  it('needs an enrolled face and a matching fresh photo, and records a verifiable chain', async () => {
    const owner = await register('jiafang', '张明')
    const signer = await register('yifang', '李四')
    const { project, document } = await ok('/v1/projects', { template: 'contract' }, owner)
    await ok(`/v1/projects/${project.id}/members`, { login: 'yifang', role: 'signer' }, owner)
    const docId = document.id
    const spots = (await ok(`/v1/docs/${docId}/signatures`, undefined, signer)).spots
    const target = spots.find((s: any) => s.kind === 'sign')
    const sig = photo()

    // not enrolled yet
    expect((await call(`/v1/docs/${docId}/sign`, { spot_id: target.id, image: sig, photo: photo() }, signer)).status).toBe(412)
    // enrol (consent required), then a different face is refused
    expect((await call('/v1/me/face', { photo: photo() }, signer)).status).toBe(400)
    const face = photo()
    await ok('/v1/me/face', { photo: face, consent: true }, signer)
    expect((await ok('/v1/me', undefined, signer)).face_enrolled).toBe(true)
    const wrong = await call(`/v1/docs/${docId}/sign`, { spot_id: target.id, image: sig, photo: photo() }, signer)
    expect(wrong.status).toBe(403)
    expect(wrong.json.error).toMatch(/不一致/)
    // the same person signs
    const r = await ok(`/v1/docs/${docId}/sign`, { spot_id: target.id, image: sig, photo: face }, signer)
    const signed = r.spots.find((s: any) => s.id === target.id)
    expect(signed.signer).toMatchObject({ name: '李四', login: 'yifang', face_score: 1 })
    expect(signed.signer.at_local).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/)
    expect(r.chain).toMatchObject({ ok: true, length: 1 })
    const rec = r.records[0]
    expect(rec).toMatchObject({ event: 'sign', user_name: '李四', has_photo: true })
    expect(rec.doc_sha256).toMatch(/^[0-9a-f]{64}$/)
    // the PDF caption names the signer, the time and the record
    const main = (await ok(`/v1/docs/${docId}/files?content=1`, undefined, owner)).files.find((f: any) => f.path === 'main.tex').text
    expect(main).toContain(`\\InkSign{${rec.path}}{李四 `)
    expect(main).toContain(`#${rec.id.slice(1, 9)}}`)
    expect(main).toMatch(/日期：\\InkDate\{\d{4}年\d{1,2}月\d{1,2}日\}/)

    // the evidence photo is visible to the signer and the owner only
    const viewer = await register('viewer2', '旁观')
    await ok(`/v1/projects/${project.id}/members`, { login: 'viewer2', role: 'viewer' }, owner)
    expect((await fetch(`${base}/v1/docs/${docId}/evidence/${rec.id}/photo?token=${viewer}`)).status).toBe(403)
    expect((await fetch(`${base}/v1/docs/${docId}/evidence/${rec.id}/photo?token=${owner}`)).status).toBe(200)

    // someone else cannot withdraw it; the signer can, with a fresh face match
    await ok('/v1/me/face', { photo: (await (async () => photo())()), consent: true }, owner)
    const editor = await register('editor9', '编辑')
    await ok(`/v1/projects/${project.id}/members`, { login: 'editor9', role: 'editor' }, owner)
    expect((await call(`/v1/docs/${docId}/unsign`, { spot_id: target.id, photo: photo() }, editor)).status).toBe(403)
    const u = await ok(`/v1/docs/${docId}/unsign`, { spot_id: target.id, photo: face }, signer)
    expect(u.records.map((x: any) => x.event)).toEqual(['sign', 'revoke'])
    expect(u.records[1].ref_id).toBe(rec.id)
    expect(u.chain).toMatchObject({ ok: true, length: 2 })
    const after = (await ok(`/v1/docs/${docId}/files?content=1`, undefined, owner)).files.find((f: any) => f.path === 'main.tex').text
    expect(after).not.toMatch(/日期：(?:\\InkDate\{)?\d{4}年/) // the date the signature filled in is a blank again

    // tampering with any stored record breaks the chain
    store.signatures.find((x) => x.id === rec.id)!.user_name = '别人'
    const ev = await ok(`/v1/docs/${docId}/evidence?token=${owner}`)
    expect(ev.chain).toMatchObject({ ok: false, broken_at: 0 })
  })

  it('will not let the agent sign', async () => {
    const t = await register('asker', '提问者')
    const { document } = await ok('/v1/projects', { template: 'contract' }, t)
    const r = await ok(`/v1/docs/${document.id}/chat`, { text: '帮我在甲方处签字' }, t)
    expect(r.messages[1].text).toMatch(/不能由 agent 代办/)
  })
})
