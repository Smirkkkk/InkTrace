import { lang, tr } from './i18n'
const KEY = 'inktrace.auth'

export interface AuthUser {
  id: string
  name: string
  login?: string | null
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
    /** the server's message key (its Chinese source text), stable across languages */
    readonly code: string | null = null,
  ) {
    super(message)
  }
}

function onUnauthorized(status: number) {
  if (status === 401 && auth.token) {
    auth.clear()
    location.href = '/'
  }
}

export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-inktrace-lang': lang, ...(auth.token ? { authorization: 'Bearer ' + auth.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let j: any = null
  try {
    j = await r.json()
  } catch {
    /* non-JSON error page */
  }
  onUnauthorized(r.status)
  if (!r.ok) throw new ApiError(r.status, j?.error ?? r.statusText, j?.code ?? null)
  return j as T
}

/** POST a file as the raw body, with upload progress. */
export function uploadFile<T = any>(path: string, file: File, onProgress?: (fraction: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', path)
    if (auth.token) xhr.setRequestHeader('authorization', 'Bearer ' + auth.token)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.setRequestHeader('x-inktrace-lang', lang)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
    xhr.onload = () => {
      let j: any = null
      try {
        j = JSON.parse(xhr.responseText)
      } catch {
        /* ignore */
      }
      onUnauthorized(xhr.status)
      if (xhr.status >= 200 && xhr.status < 300) resolve(j)
      else reject(new ApiError(xhr.status, j?.error ?? xhr.statusText, j?.code ?? null))
    }
    xhr.onerror = () => reject(new ApiError(0, tr('网络错误')))
    xhr.send(file)
  })
}

export const withToken = (path: string) => `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(auth.token ?? '')}&lang=${encodeURIComponent(lang)}`

export function wsBase(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/rooms`
}
