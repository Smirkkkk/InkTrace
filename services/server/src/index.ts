import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSources } from '@inktrace/models'
import { createApp } from './app'
import { OpenCvFace } from './face'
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
// the agent's models: agent command lines signed in here (Claude Code, Codex), Ollama, an OpenAI-compatible server
const models = process.env.INKTRACE_AGENT_MODELS === 'off' ? null : createSources({ probe: true })
const app = createApp(store, {
  secret: need('INKTRACE_SECRET'),
  workerToken: need('INKTRACE_WORKER_TOKEN'),
  dataDir: process.env.INKTRACE_DATA_DIR ?? root('data'),
  assetsDir: fileURLToPath(new URL('../assets', import.meta.url)),
  webRoot: existsSync(webRoot) ? webRoot : null,
  texBin: process.env.INKTRACE_TEXLIVE_BIN || null,
  figurePython: process.env.INKTRACE_FIGURE_PYTHON || null,
  pandoc: process.env.INKTRACE_PANDOC || 'pandoc',
  sandbox: process.env.INKTRACE_SANDBOX === 'none' ? 'none' : process.env.INKTRACE_SANDBOX === 'bwrap' ? 'bwrap' : undefined,
  devLogin: process.env.INKTRACE_DEV_LOGIN === '1',
  compileTimeoutMs: Number(process.env.INKTRACE_COMPILE_TIMEOUT || 0) * 1000 || undefined,
  // fast preview of LuaTeX documents: on with the bwrap sandbox unless INKTRACE_FAST_PREVIEW=0
  fastPreview: process.env.INKTRACE_FAST_PREVIEW === '0' ? false : process.env.INKTRACE_FAST_PREVIEW === '1' ? true : undefined,
  models,
  trustProxy: process.env.INKTRACE_TRUST_PROXY === '1',
  allowPrivateModels: process.env.INKTRACE_ALLOW_PRIVATE_MODELS === '1',
  githubClientId: process.env.INKTRACE_GITHUB_CLIENT_ID || null,
  githubClientSecret: process.env.INKTRACE_GITHUB_CLIENT_SECRET || null,
  registration: process.env.INKTRACE_REGISTRATION === 'invite' || process.env.INKTRACE_REGISTRATION === 'closed' ? process.env.INKTRACE_REGISTRATION : 'open',
  admins: (process.env.INKTRACE_ADMINS ?? '').split(',').filter(Boolean),
})
// face verification for signing: needs scripts/setup-face.sh, then INKTRACE_FACE_PYTHON and INKTRACE_FACE_MODELS
if (process.env.INKTRACE_FACE_PYTHON && process.env.INKTRACE_FACE_MODELS) {
  app.setFace(
    new OpenCvFace(app.tex, {
      python: process.env.INKTRACE_FACE_PYTHON,
      models: process.env.INKTRACE_FACE_MODELS,
      script: fileURLToPath(new URL('../face/face.py', import.meta.url)),
      dataDir: process.env.INKTRACE_DATA_DIR ?? root('data'),
    }),
  )
}

const port = Number(process.env.INKTRACE_PORT ?? 8787)
const host = process.env.INKTRACE_HOST ?? '127.0.0.1'
app.server.listen(port, host, async () => {
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'inktrace server listening', url: `http://${host}:${port}` }))
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: app.hasFace() ? 'face verification ready' : 'face verification not configured: signing is disabled' }))
  const v = await app.tex.version()
  if (models) {
    const found = (await models.list()).map((s) => `${s.name}: ${s.available ? 'ready' : s.detail}`)
    console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'agent models', found }))
  }
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: v.latexmk && v.pandoc ? 'tex toolchain ready' : 'tex toolchain incomplete: compile or conversion will fail', ...v }))
})

// a compile's snapshots live in its sandbox; end them with the server, however it ends
process.on('exit', () => app.tex.close())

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
