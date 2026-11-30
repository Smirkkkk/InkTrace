/**
 * Your own agent, on your computer. It signs in with your personal agent token
 * (avatar menu → Models and keys), works only on the tasks you send to "my
 * computer", and uses what this machine has: Claude Code or Codex signed in
 * here, Ollama, an OpenAI-compatible server. Nothing of the server's account
 * is used, and your text goes from here straight to the model you chose.
 *
 *   npm run agent -- --server https://inktrace.example.org --token itk_…
 *   (or INKTRACE_SERVER and INKTRACE_AGENT_TOKEN in the environment)
 */
import { hostname } from 'node:os'
import { createSources } from '@inktrace/models'
import { runLoop } from './loop'
import { httpApi, yjsRuntime } from './worker'

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const server = (arg('server') ?? process.env.INKTRACE_SERVER ?? '').replace(/\/+$/, '')
const token = arg('token') ?? process.env.INKTRACE_AGENT_TOKEN ?? ''
if (!/^https?:\/\//.test(server) || !token.startsWith('itk_')) {
  console.error('usage: npm run agent -- --server https://your-inktrace --token itk_…   (the token is in the avatar menu → Models and keys)')
  process.exit(2)
}
const log = (msg: string, extra?: Record<string, unknown>) => console.log(`${new Date().toLocaleTimeString()} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`)
const api = httpApi(server, token)
const runtime = yjsRuntime(server.replace(/^http/, 'ws') + '/v1/rooms')
// which models this computer can use; Claude models are checked once, in the background
const models = createSources({ probe: true })

/** Tell the server this computer is here, and which models it has. */
async function checkIn() {
  const sources = (await models.list()).map(({ id, kind, name, vendor, available, detail, efforts, models: ms }) => ({ id, kind, name, vendor, available, detail, efforts, models: ms }))
  const r = await fetch(server + '/v1/agent/heartbeat', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ host: hostname(), sources }),
  })
  if (r.status === 401) throw new Error('the token was refused: make a new one in the avatar menu → Models and keys')
  if (!r.ok) throw new Error(`check-in failed: ${r.status}`)
  return sources
}

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => (stopping = true))
try {
  const found = await checkIn()
  log(`connected to ${server} as ${hostname()}`)
  for (const s of found) log(`  ${s.available ? '✓' : '·'} ${s.name}${s.available ? '' : ' (' + s.detail + ')'}`)
} catch (err) {
  console.error(String((err as Error).message ?? err))
  process.exit(1)
}
const beat = setInterval(() => checkIn().catch((err) => log('check-in failed', { err: String((err as Error).message ?? err) })), 20_000)
await runLoop({ api, runtime, models, stepMs: 300, log, stopping: () => stopping, idleMs: 1500 })
clearInterval(beat)
log('agent stopped')
