/**
 * Play a second author for demos and manual tests: log in, join the room like
 * a browser does, and type text right after the first occurrence of a phrase.
 *
 *   node --import tsx scripts/simulate-collaborator.ts <docId> <name> <after> <insert> [stay-seconds]
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { findBlock, listBlocks } from '@inktrace/document-core'

const envFile = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

const [docId, name, after, insert, stayArg] = process.argv.slice(2)
if (!docId || !name || !after || !insert) {
  console.error('usage: simulate-collaborator.ts <docId> <name> <after> <insert> [stay-seconds]')
  process.exit(2)
}
const server = process.env.INKTRACE_SERVER_URL ?? 'http://127.0.0.1:8787'
const post = async (path: string, body: unknown, token?: string) => {
  const r = await fetch(server + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`${path}: ${j.error}`)
  return j
}

const { token, user } = await post('/v1/dev/login', { name })
const session = await post(`/v1/docs/${docId}/sessions`, {}, token)
const doc = new Y.Doc()
doc.clientID = session.client_id
const provider = new WebsocketProvider(server.replace(/^http/, 'ws') + '/v1/rooms', docId, doc, {
  WebSocketPolyfill: WebSocket as any,
  params: { session: session.session_id, token },
  disableBc: true,
})
provider.awareness.setLocalStateField('user', { name, color: 'hsl(205 70% 40%)', id: user.id })
await new Promise<void>((resolve) => provider.on('sync', (ok: boolean) => ok && resolve()))

const block = listBlocks(doc).find((b) => b.text.includes(after))
if (!block) {
  console.error(`no block contains "${after}"`)
  process.exit(1)
}
const xt = findBlock(doc, block.id)!.el.toArray()[0] as Y.XmlText
xt.insert(block.text.indexOf(after) + after.length, insert)
console.log(JSON.stringify({ msg: 'typed', name, block: block.id, after, insert, client_id: session.client_id }))
await new Promise((r) => setTimeout(r, 1000 * Number(stayArg ?? 3)))
provider.destroy()
process.exit(0)
