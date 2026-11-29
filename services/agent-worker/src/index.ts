import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { httpApi, runReplaceTerm, superdocRuntime } from './worker'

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
const runtime = superdocRuntime(serverUrl.replace(/^http/, 'ws') + '/v1/rooms')

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => (stopping = true))

log('agent worker started', { serverUrl, stepMs })
while (!stopping) {
  try {
    const task = await api.claim()
    if (!task) {
      await new Promise((r) => setTimeout(r, 800))
      continue
    }
    log('task claimed', { task: task.id, title: task.title })
    if (task.kind !== 'replace_term') {
      await api.progress(task.id, { status: 'failed', report: { reason: `unsupported task kind ${task.kind}` } })
      continue
    }
    try {
      const result = await runReplaceTerm(api, runtime, task, { stepMs, log })
      log('task finished', { task: task.id, ...result })
    } catch (err) {
      log('task crashed', { task: task.id, err: String(err) })
      await api.progress(task.id, { status: 'failed', report: { reason: String(err) } }).catch(() => {})
    }
  } catch (err) {
    log('worker loop error; retrying', { err: String(err) })
    await new Promise((r) => setTimeout(r, 2000))
  }
}
await runtime.dispose()
log('agent worker stopped')
