/** Behind a reverse proxy, login limits count per real client, not per proxy. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'

let app: ReturnType<typeof createApp>
let base = ''
beforeAll(async () => {
  app = createApp(new MemoryStore(), { secret: 'p', workerToken: 'w', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-proxy-')), assetsDir: tmpdir(), trustProxy: true, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})
afterAll(async () => {
  await app?.close()
})

const login = (who: string, from: string) =>
  fetch(base + '/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ login: who, password: 'wrong' }) }).then((r) => r.status)

describe('behind a trusted proxy', () => {
  it('throttles the client that keeps failing, not everyone behind the proxy', async () => {
    for (let i = 0; i < 30; i++) expect(await login('user' + i, '203.0.113.7')).toBe(401)
    expect(await login('someone', '203.0.113.7')).toBe(429)
    expect(await login('someone', '198.51.100.2')).toBe(401)
    // the address the proxy added last counts, not one the client sent ahead of it
    expect(await login('someone', '198.51.100.9, 203.0.113.7')).toBe(429)
  })
})

describe('invite-only registration', () => {
  let app2: ReturnType<typeof createApp>
  let base2 = ''
  beforeAll(async () => {
    app2 = createApp(new MemoryStore(), { secret: 'r', workerToken: 'w', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-reg-')), assetsDir: path.join(__dirname, '../assets'), registration: 'invite', log: () => {} })
    await new Promise<void>((r) => app2.server.listen(0, '127.0.0.1', () => r()))
    base2 = `http://127.0.0.1:${(app2.server.address() as { port: number }).port}`
  })
  afterAll(async () => {
    await app2?.close()
  })
  const call = async (p: string, body?: unknown, token?: string) => {
    const r = await fetch(base2 + p, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'accept-language': 'en', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: r.status, body: await r.json() }
  }
  const person = (login: string, invite?: string) => ({ name: login, login, password: 'secret123x', ...(invite ? { invite } : {}) })

  it('lets the first person in, then only people with an invite link', async () => {
    expect((await call('/v1/auth/config')).body).toMatchObject({ registration: 'invite', first: true })
    const owner = await call('/v1/auth/register', person('owner'))
    expect(owner.status).toBe(200)
    expect((await call('/v1/auth/config')).body.first).toBe(false)

    const stranger = await call('/v1/auth/register', person('stranger'))
    expect(stranger.status).toBe(403)
    expect((await call('/v1/auth/register', person('forger', 'x'.repeat(24)))).status).toBe(404)

    const { body: created } = await call('/v1/projects', { template: 'blank', title: 'Paper' }, owner.body.token)
    const { body: link } = await call(`/v1/projects/${created.project.id}/invites`, { role: 'editor' }, owner.body.token)
    const guest = await call('/v1/auth/register', person('guest', link.token))
    expect(guest.status).toBe(200)
  })

  it('lets people in with a sign-up code from the admin, as many as the code allows', async () => {
    const owner = (await call('/v1/auth/login', { login: 'owner', password: 'secret123x' })).body.token
    const guest = (await call('/v1/auth/login', { login: 'guest', password: 'secret123x' })).body.token
    // the first account is the admin; someone who joined later is not
    expect((await call('/v1/me', undefined, owner)).body.admin).toBe(true)
    expect((await call('/v1/me', undefined, guest)).body.admin).toBe(false)
    expect((await call('/v1/admin/codes', undefined, guest)).status).toBe(403)
    expect((await call('/v1/admin/codes', { count: 3 }, guest)).status).toBe(403)

    const made = (await call('/v1/admin/codes', { count: 2, uses: 2, note: 'lab' }, owner)).body
    expect(made.registration).toBe('invite')
    expect(made.made).toHaveLength(2)
    expect(made.made[0]).toMatch(/^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/)
    const [a, b] = made.made as string[]
    // typed loosely: lower case, no dash, spaces around
    expect((await call('/v1/auth/register', { ...person('coder1'), code: a.toLowerCase().replace('-', '') })).status).toBe(200)
    expect((await call('/v1/auth/register', { ...person('coder2'), code: ` ${a} ` })).status).toBe(200)
    const third = await call('/v1/auth/register', { ...person('coder3'), code: a })
    expect(third.status).toBe(403)
    expect(third.body.error).toMatch(/invite code/i)
    // a sign-up that fails for another reason gives the place back
    expect((await call('/v1/auth/register', { ...person('coder1'), code: b })).status).toBe(409)
    const codes = (await call('/v1/admin/codes', undefined, owner)).body.codes as any[]
    const ca = codes.find((c) => c.code === a)
    expect(ca).toMatchObject({ uses: 2, max_uses: 2, note: 'lab', revoked_at: null, expires_at: null })
    expect(ca.used_by.map((u: any) => u.login).sort()).toEqual(['coder1', 'coder2'])
    expect(codes.find((c) => c.code === b).uses).toBe(0)

    await call(`/v1/admin/codes/${b}/revoke`, {}, owner)
    expect((await call('/v1/auth/register', { ...person('coder4'), code: b })).status).toBe(403)
    const [c] = (await call('/v1/admin/codes', { count: 1, days: 7 }, owner)).body.made
    expect((await call('/v1/admin/codes', undefined, owner)).body.codes.find((x: any) => x.code === c).expires_at > new Date().toISOString()).toBe(true)
    // guessing codes is throttled
    for (let i = 0; i < 30; i++) await call('/v1/auth/register', { ...person('guess' + i), code: 'AAAAA-AAAAA' })
    expect((await call('/v1/auth/register', { ...person('guessx'), code: c })).status).toBe(429)
  })
})
