/**
 * Play a second author for demos and manual tests: log in, join the room as a
 * SuperDoc session (like a browser editor), and type text at an offset inside
 * the first paragraph that contains a phrase.
 *
 *   node --import tsx scripts/simulate-collaborator.ts <docId> <name> <phrase> <insert> [offset-in-phrase]
 *
 * Example: type "统一" inside the agent's "分析框架" (after "分析"):
 *   node --import tsx scripts/simulate-collaborator.ts d_xxx 作者B 分析框架 统一 2
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { superdocRuntime } from '../services/agent-worker/src/worker'

const envFile = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

const [docId, name, phrase, insert, offArg] = process.argv.slice(2)
if (!docId || !name || !phrase || !insert) {
  console.error('usage: simulate-collaborator.ts <docId> <name> <phrase> <insert> [offset-in-phrase]')
  process.exit(2)
}
const server = process.env.INKTRACE_SERVER_URL ?? 'http://127.0.0.1:8787'
const call = async (path: string, body?: unknown, token?: string) => {
  const r = await fetch(server + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`${path}: ${j.error}`)
  return j
}

const { token } = await call('/v1/dev/login', { name })
const { blocks } = await call(`/v1/docs/${docId}/blocks`, undefined, token)
const block = blocks.find((b: { text: string }) => b.text.includes(phrase))
if (!block) {
  console.error(`no paragraph contains "${phrase}"`)
  process.exit(1)
}
const at = block.text.indexOf(phrase) + Number(offArg ?? phrase.length)
const session = await call(`/v1/docs/${docId}/sessions`, {}, token)
const runtime = superdocRuntime(server.replace(/^http/, 'ws') + '/v1/rooms', { name, email: 'collaborator@inktrace.local' })
const doc = await runtime.open(docId, { session_id: session.session_id, auth: session.auth })
const res = await doc.replace({ blockId: block.id, start: at, end: at }, insert, await doc.revision())
console.log(JSON.stringify({ msg: res.ok ? 'typed' : 'failed', name, block: block.id, at, insert, ...(res.ok ? {} : res) }))
await new Promise((r) => setTimeout(r, 800))
await doc.close()
await runtime.dispose()
process.exit(res.ok ? 0 : 1)
