/**
 * GitHub through its REST API, with a person's token: no git on the server,
 * nothing cloned to disk. Files are compared by their git blob hashes, so only
 * what changed is fetched or sent.
 */
import { createHash } from 'node:crypto'

/** git's hash of a file: sha1("blob <size>\0" + bytes) */
export const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export interface TreeEntry {
  path: string
  sha: string
  size: number
}

export interface RepoInfo {
  full_name: string
  private: boolean
  default_branch: string
  description: string | null
  pushed_at: string | null
  can_push: boolean
}

export interface GitHub {
  user(): Promise<{ login: string; id: number; name: string | null }>
  /** the repositories this person can open: their own, as a collaborator, and their organizations', most recently pushed first */
  repos(): Promise<RepoInfo[]>
  repo(repo: string): Promise<{ default_branch: string; can_push: boolean; private: boolean; html_url: string }>
  /** the branch's head commit and its tree; null when the branch (or the whole repository) has no commits */
  head(repo: string, branch: string): Promise<{ sha: string; tree: string } | null>
  /** the files (blobs) of a tree, recursively */
  files(repo: string, tree: string): Promise<TreeEntry[]>
  blob(repo: string, sha: string): Promise<Buffer>
  createBlob(repo: string, bytes: Buffer): Promise<string>
  createTree(repo: string, base: string | null, entries: Array<{ path: string; sha: string | null }>): Promise<string>
  /** without an author, GitHub records the token's owner */
  createCommit(repo: string, c: { message: string; tree: string; parents: string[]; author?: { name: string; email: string } }): Promise<string>
  /** move the branch to a commit, refusing anything but a fast-forward; creates the branch if it is new */
  setBranch(repo: string, branch: string, sha: string, exists: boolean): Promise<void>
  /** the first file of an empty repository (the Git Data API needs at least one commit) */
  firstFile(repo: string, branch: string, path: string, bytes: Buffer, message: string): Promise<void>
}

export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/

export function github(token: string, http: typeof fetch = fetch): GitHub {
  const call = async (method: string, path: string, body?: unknown) => {
    let r: Response
    try {
      r = await http('https://api.github.com' + path, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'InkTrace',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      })
    } catch (err) {
      throw new GitHubError(`cannot reach GitHub: ${String((err as Error).message ?? err)}`, 0)
    }
    const j: any = r.status === 204 ? {} : await r.json().catch(() => ({}))
    if (!r.ok) throw new GitHubError(String(j.message ?? r.statusText ?? r.status), r.status)
    return j
  }
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/')
  return {
    async user() {
      const j = await call('GET', '/user')
      return { login: String(j.login), id: Number(j.id), name: j.name ? String(j.name) : null }
    },
    async repos() {
      const out: RepoInfo[] = []
      for (let page = 1; page <= 3; page++) {
        const j = await call('GET', `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`)
        if (!Array.isArray(j)) break
        for (const r of j)
          out.push({ full_name: String(r.full_name), private: !!r.private, default_branch: String(r.default_branch ?? 'main'), description: r.description ? String(r.description) : null, pushed_at: r.pushed_at ? String(r.pushed_at) : null, can_push: !!r.permissions?.push })
        if (j.length < 100) break
      }
      return out
    },
    async repo(repo) {
      const j = await call('GET', `/repos/${enc(repo)}`)
      return { default_branch: String(j.default_branch ?? 'main'), can_push: !!j.permissions?.push, private: !!j.private, html_url: String(j.html_url) }
    },
    async head(repo, branch) {
      try {
        const ref = await call('GET', `/repos/${enc(repo)}/git/ref/heads/${enc(branch)}`)
        const commit = await call('GET', `/repos/${enc(repo)}/git/commits/${ref.object.sha}`)
        return { sha: String(ref.object.sha), tree: String(commit.tree.sha) }
      } catch (err) {
        // no such branch, or an empty repository
        if (err instanceof GitHubError && (err.status === 404 || err.status === 409)) return null
        throw err
      }
    },
    async files(repo, tree) {
      const j = await call('GET', `/repos/${enc(repo)}/git/trees/${tree}?recursive=1`)
      if (j.truncated) throw new GitHubError('the repository is too large to sync (GitHub truncated its file list)', 413)
      return (j.tree ?? []).filter((e: any) => e.type === 'blob' && (e.mode === '100644' || e.mode === '100755')).map((e: any) => ({ path: String(e.path), sha: String(e.sha), size: Number(e.size ?? 0) }))
    },
    async blob(repo, sha) {
      const j = await call('GET', `/repos/${enc(repo)}/git/blobs/${sha}`)
      return Buffer.from(String(j.content ?? ''), j.encoding === 'base64' ? 'base64' : 'utf8')
    },
    async createBlob(repo, bytes) {
      return String((await call('POST', `/repos/${enc(repo)}/git/blobs`, { content: bytes.toString('base64'), encoding: 'base64' })).sha)
    },
    async createTree(repo, base, entries) {
      const tree = entries.map((e) => ({ path: e.path, mode: '100644', type: 'blob', sha: e.sha }))
      return String((await call('POST', `/repos/${enc(repo)}/git/trees`, { ...(base ? { base_tree: base } : {}), tree })).sha)
    },
    async createCommit(repo, c) {
      return String((await call('POST', `/repos/${enc(repo)}/git/commits`, { message: c.message, tree: c.tree, parents: c.parents, ...(c.author ? { author: { ...c.author, date: new Date().toISOString() } } : {}) })).sha)
    },
    async setBranch(repo, branch, sha, exists) {
      if (exists) await call('PATCH', `/repos/${enc(repo)}/git/refs/heads/${enc(branch)}`, { sha, force: false })
      else await call('POST', `/repos/${enc(repo)}/git/refs`, { ref: `refs/heads/${branch}`, sha })
    },
    async firstFile(repo, branch, path, bytes, message) {
      await call('PUT', `/repos/${enc(repo)}/contents/${enc(path)}`, { message, content: bytes.toString('base64'), branch })
    },
  }
}

/**
 * Signing in with GitHub's device flow (an OAuth app with device flow on; no
 * callback address needed, so it works on any server): the person enters a
 * short code at github.com/login/device, and the server collects the token.
 */
export async function deviceStart(clientId: string, http: typeof fetch = fetch) {
  const r = await http('https://github.com/login/device/code', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'InkTrace' },
    body: JSON.stringify({ client_id: clientId, scope: 'repo' }),
    signal: AbortSignal.timeout(20_000),
  })
  const j: any = await r.json().catch(() => ({}))
  if (!r.ok || !j.device_code) throw new GitHubError(String(j.error_description ?? j.error ?? r.status), r.status || 502)
  return { device_code: String(j.device_code), user_code: String(j.user_code), verification_uri: String(j.verification_uri), interval: Number(j.interval ?? 5), expires_in: Number(j.expires_in ?? 900) }
}
/** the token once the person has entered the code; null while they haven't yet */
export async function devicePoll(clientId: string, deviceCode: string, http: typeof fetch = fetch): Promise<string | null> {
  const r = await http('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'InkTrace' },
    body: JSON.stringify({ client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    signal: AbortSignal.timeout(20_000),
  })
  const j: any = await r.json().catch(() => ({}))
  if (j.access_token) return String(j.access_token)
  if (j.error === 'authorization_pending' || j.error === 'slow_down') return null
  throw new GitHubError(String(j.error_description ?? j.error ?? r.status), 400)
}

/**
 * Signing in with GitHub on its own website (an OAuth app with a client secret
 * and this server's callback address): the person approves InkTrace there and
 * GitHub sends them back with a code, which the server trades for a token.
 */
export const authorizeUrl = (clientId: string, state: string) =>
  `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, scope: 'repo', state, allow_signup: 'true' })}`
export async function webExchange(clientId: string, clientSecret: string, code: string, http: typeof fetch = fetch): Promise<string> {
  const r = await http('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'InkTrace' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    signal: AbortSignal.timeout(20_000),
  })
  const j: any = await r.json().catch(() => ({}))
  if (j.access_token) return String(j.access_token)
  throw new GitHubError(String(j.error_description ?? j.error ?? r.status), 400)
}

/** "owner/name" from what a person pastes: the name itself, or a GitHub address */
export function repoName(raw: string): string | null {
  let s = raw.trim().replace(/\.git$/, '').replace(/\/+$/, '')
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com[/:]([^/]+\/[^/?#]+)/i.exec(s) ?? /^git@github\.com:([^/]+\/[^/?#]+)$/i.exec(s)
  if (m) s = m[1].replace(/\.git$/, '')
  return REPO_RE.test(s) ? s : null
}
