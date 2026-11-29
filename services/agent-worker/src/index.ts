import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSources } from '@inktrace/models'
import { runEdit, runReplaceReview, runRevise } from './agent'
import { httpApi, runReplaceTerm, yjsRuntime } from './worker'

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
while (!stopping) {
  try {
    const task = await api.claim()
    if (!task) {
      await new Promise((r) => setTimeout(r, 800))
      continue
    }
    log('task claimed', { task: task.id, title: task.title })
    if (!['replace_term', 'edit', 'revise'].includes(task.kind)) {
      await api.progress(task.id, { status: 'failed', report: { reason: `unsupported task kind ${task.kind}` } })
      continue
    }
    try {
      const opts = { stepMs, log, models }
      const result =
        task.kind === 'edit'
          ? await runEdit(api, runtime, task, opts)
          : task.kind === 'revise'
            ? await runRevise(api, runtime, task, opts)
            : task.params.mode === 'review'
              ? await runReplaceReview(api, task)
              : await runReplaceTerm(api, runtime, task, { stepMs, log })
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
log('agent worker stopped')
