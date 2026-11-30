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
import { runLocalAgent } from './local-agent'

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const server = (arg('server') ?? process.env.INKTRACE_SERVER ?? '').replace(/\/+$/, '')
const token = arg('token') ?? process.env.INKTRACE_AGENT_TOKEN ?? ''
if (!/^https?:\/\//.test(server) || !token.startsWith('itk_')) {
  console.error('usage: npm run agent -- --server https://your-inktrace --token itk_…   (the token is in the avatar menu → My connections)')
  process.exit(2)
}
const log = (msg: string, extra?: Record<string, unknown>) => console.log(`${new Date().toLocaleTimeString()} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`)

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => (stopping = true))
try {
  await runLocalAgent({ server, token, log, stopping: () => stopping })
} catch (err) {
  console.error(String((err as Error).message ?? err))
  process.exit(1)
}
