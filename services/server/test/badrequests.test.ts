/**
 * No request may stop the server. A scanner's "GET //%2e%2e%2f%2eenv" once did: new URL threw
 * outside any handler, and Node ended the process. Raw sockets, so nothing tidies the paths first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp, requestUrl } from '../src/app'
import { MemoryStore } from '../src/store/memory'

let app: ReturnType<typeof createApp>
let port = 0

/** the status code the server answers a raw request line with, or 0 if it closed without one */
function raw(line: string): Promise<number> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`))
    let got = ''
    s.on('data', (d) => (got += d.toString('latin1')))
    s.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(got)?.[1] ?? 0)))
    s.on('error', () => resolve(0))
  })
}

describe('requests that are not well formed', () => {
  beforeAll(async () => {
    const web = mkdtempSync(path.join(tmpdir(), 'inktrace-bad-web-'))
    writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>InkTrace</title>')
    app = createApp(new MemoryStore(), { secret: 'bad', workerToken: 'bad-worker', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-bad-')), assetsDir: path.join(__dirname, '../assets'), webRoot: web, log: () => {} })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    port = (app.server.address() as { port: number }).port
  })
  afterAll(async () => {
    await app?.close()
  })

  it('answers them and keeps serving', async () => {
    for (const line of [
      'GET //%2e%2e%2f%2eenv HTTP/1.1', // the one that stopped inktrace.org
      'GET //..%2f..%2f HTTP/1.1',
      'GET /%E0%A4%A HTTP/1.1', // not valid percent-encoding
      'GET /v1/projects/%E0%A4%A HTTP/1.1',
      'HEAD //%zz HTTP/1.1',
    ]) {
      const status = await raw(line)
      expect(status, line).toBeGreaterThanOrEqual(200)
      expect(status, line).toBeLessThan(500)
    }
    expect(await raw('GET /v1/auth/config HTTP/1.1')).toBe(200)
    expect(await raw('GET / HTTP/1.1')).toBe(200)
  })

  it('reads any request path as a path', () => {
    expect(requestUrl({ url: '//%2e%2e%2f%2eenv' }).pathname).toBe('//%2e%2e%2f%2eenv')
    expect(requestUrl({ url: '//evil.example/x?y=1' }).host).toBe('local')
    expect(requestUrl({ url: '/v1/x?a=1' }).searchParams.get('a')).toBe('1')
    expect(requestUrl({}).pathname).toBe('/')
  })
})
