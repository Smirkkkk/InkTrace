import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createApp } from './app'
import { PgStore } from './store/pg'

const root = (p: string) => fileURLToPath(new URL('../../../' + p, import.meta.url))
const envFile = root('.env')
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

const webRoot = root('apps/web/dist')
const app = createApp(store, {
  secret: need('INKTRACE_SECRET'),
  workerToken: need('INKTRACE_WORKER_TOKEN'),
  dataDir: process.env.INKTRACE_DATA_DIR ?? root('data'),
  assetsDir: fileURLToPath(new URL('../assets', import.meta.url)),
  webRoot: existsSync(webRoot) ? webRoot : null,
  texBin: process.env.INKTRACE_TEXLIVE_BIN || null,
  pandoc: process.env.INKTRACE_PANDOC || 'pandoc',
  sandbox: process.env.INKTRACE_SANDBOX === 'none' ? 'none' : process.env.INKTRACE_SANDBOX === 'bwrap' ? 'bwrap' : undefined,
})

const port = Number(process.env.INKTRACE_PORT ?? 8787)
const host = process.env.INKTRACE_HOST ?? '127.0.0.1'
app.server.listen(port, host, async () => {
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'inktrace server listening', url: `http://${host}:${port}` }))
  const v = await app.tex.version()
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: v.latexmk && v.pandoc ? 'tex toolchain ready' : 'tex toolchain incomplete: compile or conversion will fail', ...v }))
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
