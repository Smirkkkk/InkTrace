import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSources } from '@inktrace/models'
import { runLoop } from './loop'
import { httpApi, yjsRuntime } from './worker'

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

const serverUrl = process.env.INKTRACE_SERVER_URL ?? 'http://127.0.0.1:8787'
const token = process.env.INKTRACE_WORKER_TOKEN
if (!token) {
  console.error('missing INKTRACE_WORKER_TOKEN; see .env.example')
  process.exit(1)
}
const stepMs = Number(process.env.INKTRACE_AGENT_STEP_MS ?? 700)
const log = (msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }))
const api = httpApi(serverUrl, token)
const runtime = yjsRuntime(serverUrl.replace(/^http/, 'ws') + '/v1/rooms')
const models = createSources()

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => (stopping = true))

log('agent worker started', { serverUrl, stepMs })
await runLoop({ api, runtime, models, stepMs, log, stopping: () => stopping })
log('agent worker stopped')
