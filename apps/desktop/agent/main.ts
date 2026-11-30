/**
 * The agent inside the desktop app: bundled with Node into one program, which
 * the app runs in the background. The app passes the server and the token in
 * the environment and reads one JSON line per event from stdout:
 *   {"event":"status","state":"connected","host":…,"sources":[…]}
 *   {"event":"status","state":"error","code":"token_refused"|"unreachable"|…,"message":…}
 *   {"event":"log","msg":…}
 * Exit codes: 0 stopped, 2 not set up, 3 token refused, 1 anything else.
 */
import { execFileSync } from 'node:child_process'
import { TokenRefused, runLocalAgent } from '../../../services/agent-worker/src/local-agent'

const say = (o: object) => process.stdout.write(JSON.stringify(o) + '\n')

// An app opened from the Dock, Finder or Start menu does not get the login shell's PATH.
// Ask the shell for it, so Claude Code, Codex and Ollama are found where a terminal finds them.
function loginPath() {
  if (process.platform === 'win32') return
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  try {
    const out = execFileSync(shell, ['-ilc', 'printf "__INKTRACE_PATH__%s__INKTRACE_PATH__" "$PATH"'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = /__INKTRACE_PATH__(.*)__INKTRACE_PATH__/s.exec(out)
    if (m?.[1]) process.env.PATH = [...new Set([...m[1].split(':'), ...String(process.env.PATH ?? '').split(':')])].filter(Boolean).join(':')
  } catch {
    // keep what we have; the agent also looks in the usual places
  }
}

const server = String(process.env.INKTRACE_SERVER ?? '').replace(/\/+$/, '')
const token = String(process.env.INKTRACE_AGENT_TOKEN ?? '')
if (!/^https?:\/\//.test(server) || !token.startsWith('itk_')) {
  say({ event: 'status', state: 'error', code: 'not_set_up', message: 'INKTRACE_SERVER and INKTRACE_AGENT_TOKEN are needed' })
  process.exit(2)
}
loginPath()

let stopping = false
const stop = () => {
  stopping = true
  setTimeout(() => process.exit(0), 4000).unref()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
// the app keeps our stdin open; when it goes away, so do we
process.stdin.on('end', stop)
process.stdin.on('error', stop)
process.stdin.resume()

runLocalAgent({
  server,
  token,
  stopping: () => stopping,
  log: (msg, extra) => say({ event: 'log', msg, ...(extra ? { extra } : {}) }),
  status: (s) => say({ event: 'status', ...s }),
})
  .then(() => process.exit(0))
  .catch((err) => {
    const refused = err instanceof TokenRefused
    // (a refused token was reported already)
    if (!refused) say({ event: 'status', state: 'error', code: 'failed', message: String((err as Error)?.message ?? err) })
    process.exit(refused ? 3 : 1)
  })
