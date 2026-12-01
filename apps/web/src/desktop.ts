/**
 * Inside the InkTrace desktop app (apps/desktop): the app runs the agent on
 * this computer in the background, and the page hands it the person's agent
 * token. `desktop` is null in a browser.
 */
import { api } from './api'

export interface DesktopAgent {
  /** off: no token yet; starting; connected; error (code: token_refused, unreachable, stopped, missing, spawn…); paused */
  state: 'off' | 'starting' | 'connected' | 'error' | 'paused'
  code: string
  /** exits in a row without connecting (desktop 0.1.6 on; older apps leave it out) */
  failures?: number
  message: string
  host: string
  paused: boolean
  has_token: boolean
  server: string
  version: string
  update: { version: string; page: string } | null
}

type Invoke = <R>(cmd: string, args?: Record<string, unknown>) => Promise<R>
const invoke: Invoke | undefined = (window as unknown as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke

export const desktop = invoke
  ? {
      status: () => invoke<DesktopAgent>('agent_status'),
      connect: (token: string) => invoke<DesktopAgent>('agent_connect', { token }),
      pause: (paused: boolean) => invoke<DesktopAgent>('agent_pause', { paused }),
      disconnect: () => invoke<DesktopAgent>('agent_disconnect'),
      setLang: (lang: string) => invoke('set_lang', { lang }).catch(() => {}),
      openExternal: (url: string) => invoke('open_external', { url }),
    }
  : null

/** where the desktop app is downloaded */
export const DESKTOP_DOWNLOAD = 'https://github.com/XuweiyiChen/InkTrace/releases/latest'

/** A new agent token for this person, handed to the app's agent (it replaces any earlier token). */
export async function connectThisComputer() {
  const { token } = await api<{ token: string }>('/v1/me/agent/token', {})
  return desktop!.connect(token)
}

/** Wait until the server sees this computer's agent (it checks in on start, then every 20 seconds). */
export async function untilOnline(tries = 15) {
  for (let i = 0; i < tries; i++) {
    const { agent } = await api<{ agent: { online: boolean } | null }>('/v1/me/agent').catch(() => ({ agent: null }))
    if (agent?.online) return true
    await new Promise((r) => setTimeout(r, 1500))
  }
  return false
}
