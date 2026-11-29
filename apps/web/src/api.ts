const KEY = 'inktrace.auth'

export interface AuthUser {
  id: string
  name: string
}

function load(): { token: string; user: AuthUser } | null {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

let state = load()

export const auth = {
  get token() {
    return state?.token ?? null
  },
  get user() {
    return state?.user ?? null
  },
  save(token: string, user: AuthUser) {
    state = { token, user }
    try {
      localStorage.setItem(KEY, JSON.stringify(state))
    } catch {
      /* private mode: stay logged in for this page only */
    }
  },
  clear() {
    state = null
    try {
      localStorage.removeItem(KEY)
    } catch {
      /* ignore */
    }
  },
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth.token ? { authorization: 'Bearer ' + auth.token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let j: any = null
  try {
    j = await r.json()
  } catch {
    /* non-JSON error page */
  }
  if (r.status === 401 && auth.token) {
    auth.clear()
    location.reload()
  }
  if (!r.ok) throw new ApiError(r.status, j?.error ?? r.statusText)
  return j as T
}

export function wsBase(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/rooms`
}
