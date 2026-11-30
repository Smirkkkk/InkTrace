/**
 * A person's own agent, on their computer: it signs in with their agent token,
 * tells the server which models this machine has (every 20 seconds), and works
 * only on the tasks they send to "my computer". Used by `npm run agent` and by
 * the desktop app, which runs it in the background. "Detect again" in the model
 * menu reaches it too: the server asks, it checks its models anew and reports.
 */
import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'
import { createSources } from '@inktrace/models'
import { runLoop } from './loop'
import { httpApi, yjsRuntime } from './worker'

export interface LocalAgentOptions {
  server: string
  token: string
  log: (msg: string, extra?: Record<string, unknown>) => void
  stopping: () => boolean
  /** what the desktop app shows: connected (with this computer's models), or why not */
  status?: (s: { state: 'connected'; host: string; sources: Array<{ name: string; available: boolean; detail: string }> } | { state: 'error'; code: 'token_refused' | 'unreachable'; message: string }) => void
}

export class TokenRefused extends Error {}

/** The name people know their computer by: on a Mac its own name, not a network's name for it (a VPN gives one like d-172-…) */
export function computerName() {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (name) return name.slice(0, 80)
    } catch {
      /* no name set */
    }
  }
  return hostname()
}

/** Runs until `stopping()`; throws TokenRefused when the server no longer accepts the token. */
export async function runLocalAgent(o: LocalAgentOptions) {
  const server = o.server.replace(/\/+$/, '')
  const host = computerName()
  // which models this computer can use; Claude models are checked in the background, again when Claude Code updates
  const models = createSources({ probe: true })
  const checkIn = async (rescanned?: string) => {
    const sources = (await models.list()).map(({ id, kind, name, vendor, available, detail, efforts, models: ms, checking }) => ({ id, kind, name, vendor, available, detail, efforts, models: ms, ...(checking ? { checking } : {}) }))
    const r = await fetch(server + '/v1/agent/heartbeat', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + o.token, 'content-type': 'application/json' },
      body: JSON.stringify({ host, sources, can_rescan: true, ...(rescanned ? { rescanned } : {}) }),
    })
    if (r.status === 401) throw new TokenRefused('the token was refused: make a new one in the avatar menu → My connections')
    if (!r.ok) throw new Error(`check-in failed: ${r.status}`)
    const j = (await r.json().catch(() => null)) as { rescan?: unknown } | null
    if (typeof j?.rescan === 'string') rescan(j.rescan)
    return sources
  }
  // "detect again": check every model anew, say so meanwhile, and report when done
  let rescanning = false
  const rescan = (id: string) => {
    if (rescanning) return
    rescanning = true
    o.log('checking which models this computer can use')
    const done = models.list(true)
    checkIn().catch(() => {})
    done
      .then(() => checkIn(id))
      .catch((err) => o.log('check-in failed', { err: String((err as Error)?.message ?? err) }))
      .finally(() => (rescanning = false))
  }
  const api = httpApi(server, o.token, { onClaim: (reply) => typeof reply.rescan === 'string' && rescan(reply.rescan) })
  const runtime = yjsRuntime(server.replace(/^http/, 'ws') + '/v1/rooms')
  const report = (err: unknown) => {
    const message = String((err as Error)?.message ?? err)
    o.status?.({ state: 'error', code: err instanceof TokenRefused ? 'token_refused' : 'unreachable', message })
    return message
  }

  // the first check-in: a refused token ends here; an unreachable server is tried again
  for (;;) {
    try {
      const found = await checkIn()
      o.log(`connected to ${server} as ${host}`)
      for (const s of found) o.log(`  ${s.available ? '✓' : '·'} ${s.name}${s.available ? '' : ' (' + s.detail + ')'}`)
      o.status?.({ state: 'connected', host, sources: found.map((s) => ({ name: s.name, available: s.available, detail: s.detail })) })
      break
    } catch (err) {
      const message = report(err)
      if (err instanceof TokenRefused || o.stopping()) throw err
      o.log('cannot reach the server yet; trying again in 10 seconds', { err: message })
      await new Promise((r) => setTimeout(r, 10_000))
    }
  }
  let refused: TokenRefused | null = null
  let down = false
  const beat = setInterval(
    () =>
      checkIn()
        .then((found) => {
          if (down) o.status?.({ state: 'connected', host, sources: found.map((s) => ({ name: s.name, available: s.available, detail: s.detail })) })
          down = false
        })
        .catch((err) => {
          down = true
          if (err instanceof TokenRefused) refused = err
          o.log('check-in failed', { err: report(err) })
        }),
    20_000,
  )
  try {
    await runLoop({ api, runtime, models, stepMs: 300, log: o.log, stopping: () => o.stopping() || !!refused, idleMs: 1500 })
  } finally {
    clearInterval(beat)
  }
  if (refused) throw refused
  o.log('agent stopped')
}
