import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createApp } from './app'
import { PgStore } from './store/pg'

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

const need = (k: string) => {
  const v = process.env[k]
  if (!v) {
    console.error(`missing ${k}; copy .env.example to .env (or run scripts/dev-env.sh)`)
    process.exit(1)
  }
  return v
}

const store = new PgStore(need('DATABASE_URL'))
await store.init()

const webRoot = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url))
const app = createApp(store, {
  secret: need('INKTRACE_SECRET'),
  workerToken: need('INKTRACE_WORKER_TOKEN'),
  webRoot: existsSync(webRoot) ? webRoot : null,
  activeEditMs: Number(process.env.INKTRACE_ACTIVE_EDIT_MS ?? 2500),
})

const port = Number(process.env.INKTRACE_PORT ?? 8787)
const host = process.env.INKTRACE_HOST ?? '127.0.0.1'
app.server.listen(port, host, () => {
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'inktrace server listening', url: `http://${host}:${port}` }))
})

let closing = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (closing) return
    closing = true
    await app.close()
    await store.close()
    process.exit(0)
  })
}
