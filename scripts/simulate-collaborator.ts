/**
 * Play a second author for demos and manual tests: log in, join the room as a
 * Yjs session (like a browser editor), and type text at an offset inside the
 * first occurrence of a phrase in any project file.
 *
 *   node --import tsx scripts/simulate-collaborator.ts <docId> <name> <phrase> <insert> [offset-in-phrase]
 *
 * Example: type "统一" inside the agent's "分析框架" (after "分析"):
 *   node --import tsx scripts/simulate-collaborator.ts d_xxx 作者B 分析框架 统一 2
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { yjsRuntime } from '../services/agent-worker/src/worker'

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
const { files } = await call(`/v1/docs/${docId}/files?content=1`, undefined, token)
const file = files.find((f: { text?: string }) => f.text?.includes(phrase))
if (!file) {
  console.error(`no file contains "${phrase}"`)
  process.exit(1)
}
const at = file.text.indexOf(phrase) + Number(offArg ?? phrase.length)
const session = await call(`/v1/docs/${docId}/sessions`, {}, token)
const runtime = yjsRuntime(server.replace(/^http/, 'ws') + '/v1/rooms')
const doc = await runtime.open(docId, { session_id: session.session_id, auth: session.auth })
const res = doc.replace(file.id, at, at, '', insert)
console.log(JSON.stringify({ msg: res.ok ? 'typed' : 'failed', name, path: file.path, at, insert, ...(res.ok ? {} : res) }))
await new Promise((r) => setTimeout(r, 800))
await doc.close()
process.exit(res.ok ? 0 : 1)
