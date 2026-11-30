/**
 * A project that follows a GitHub repository: import, pull (merged by line),
 * push (one commit), conflicts, and collaborators syncing through the
 * linker's account. GitHub here is an in-memory stand-in with the same rules
 * that matter: blobs by git hash, trees, commits, fast-forward-only branches.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileByPath, applyEditsToYText } from '@inktrace/document-core'
import { createApp } from '../src/app'
import { GitHubError, gitBlobSha, type GitHub } from '../src/github'
import { MemoryStore } from '../src/store/memory'

// ---- the stand-in
class Repo {
  blobs = new Map<string, Buffer>()
  trees = new Map<string, Map<string, string>>()
  commits = new Map<string, { tree: string; parents: string[]; message: string; author?: { name: string; email: string } }>()
  refs = new Map<string, string>()
  writers = new Set<string>()
  blob(b: Buffer) {
    const sha = gitBlobSha(b)
    this.blobs.set(sha, b)
    return sha
  }
  tree(files: Map<string, string>) {
    const sha = createHash('sha1').update(JSON.stringify([...files].sort())).digest('hex')
    this.trees.set(sha, new Map(files))
    return sha
  }
  commit(tree: string, parents: string[], message: string, author?: { name: string; email: string }) {
    const sha = createHash('sha1').update(tree + parents.join() + message + Math.random()).digest('hex')
    this.commits.set(sha, { tree, parents, message, author })
    return sha
  }
  /** what someone does on GitHub: commit these files on top of the branch */
  edit(branch: string, files: Record<string, string | null>) {
    const head = this.refs.get(branch)
    const cur = new Map(head ? this.trees.get(this.commits.get(head)!.tree)! : [])
    for (const [p, t] of Object.entries(files)) t === null ? cur.delete(p) : cur.set(p, this.blob(Buffer.from(t)))
    this.refs.set(branch, this.commit(this.tree(cur), head ? [head] : [], 'on github'))
  }
  read(branch: string, p: string) {
    const sha = this.trees.get(this.commits.get(this.refs.get(branch)!)!.tree)!.get(p)
    return sha ? this.blobs.get(sha)!.toString() : null
  }
}
const repos = new Map<string, Repo>()
const people: Record<string, { login: string; id: number }> = { 'ghp_alice_000000000000000000': { login: 'alice', id: 1 }, 'ghp_bob_00000000000000000000': { login: 'bob', id: 2 } }
const calls: string[] = []
function fake(token: string): GitHub {
  const who = people[token]
  const need = () => {
    if (!who) throw new GitHubError('Bad credentials', 401)
  }
  const repoOf = (name: string) => {
    need()
    const r = repos.get(name)
    if (!r) throw new GitHubError('Not Found', 404)
    return r
  }
  const write = (r: Repo) => {
    if (!r.writers.has(who.login)) throw new GitHubError('Resource not accessible', 403)
  }
  return {
    async user() {
      need()
      return { login: who.login, id: who.id, name: who.login.toUpperCase() }
    },
    async repo(name) {
      const r = repoOf(name)
      return { default_branch: 'main', can_push: r.writers.has(who.login), private: true, html_url: 'https://github.com/' + name }
    },
    async head(name, branch) {
      const r = repoOf(name)
      const sha = r.refs.get(branch)
      return sha ? { sha, tree: r.commits.get(sha)!.tree } : null
    },
    async files(name, tree) {
      const t = repoOf(name).trees.get(tree)!
      return [...t].map(([p, sha]) => ({ path: p, sha, size: repoOf(name).blobs.get(sha)!.length }))
    },
    async blob(name, sha) {
      calls.push('blob')
      const b = repoOf(name).blobs.get(sha)
      if (!b) throw new GitHubError('Not Found', 404)
      return b
    },
    async createBlob(name, bytes) {
      const r = repoOf(name)
      write(r)
      if (!r.refs.size) throw new GitHubError('Git Repository is empty.', 409)
      return r.blob(bytes)
    },
    async createTree(name, base, entries) {
      const r = repoOf(name)
      write(r)
      const cur = new Map(base ? r.trees.get(base)! : [])
      for (const e of entries) e.sha === null ? cur.delete(e.path) : cur.set(e.path, e.sha)
      return r.tree(cur)
    },
    async createCommit(name, c) {
      const r = repoOf(name)
      write(r)
      return r.commit(c.tree, c.parents, c.message, c.author)
    },
    async setBranch(name, branch, sha, exists) {
      const r = repoOf(name)
      write(r)
      const cur = r.refs.get(branch)
      if (exists ? !cur || !r.commits.get(sha)!.parents.includes(cur) : !!cur) throw new GitHubError('Update is not a fast forward', 422)
      r.refs.set(branch, sha)
    },
    async firstFile(name, branch, p, bytes, message) {
      const r = repoOf(name)
      write(r)
      r.refs.set(branch, r.commit(r.tree(new Map([[p, r.blob(bytes)]])), [], message))
    },
  }
}

let app: ReturnType<typeof createApp>
let store: MemoryStore
let base = ''
beforeAll(async () => {
  store = new MemoryStore()
  app = createApp(store, { secret: 'gh', workerToken: 'w', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-gh-')), assetsDir: path.join(__dirname, '../assets'), devLogin: true, github: fake, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})
afterAll(async () => {
  await app?.close()
})

async function call(p: string, body?: unknown, token?: string) {
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'zh-CN', 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, body: await r.json() }
}
const person = async (name: string) => (await call('/v1/dev/login', { name })).body as { token: string; user: { id: string } }

/** a person typing in the editor: rewrite a file as one of their sessions */
async function type(docId: string, uid: string, p: string, fn: (s: string) => string) {
  const room = await app.rooms.get(docId)
  const s = await store.createSession({ id: 's' + Math.random().toString(36).slice(2), doc_id: docId, kind: 'human', user_id: uid, task_id: null, op_id: null })
  room.applyAs(s, (y) => {
    const t = fileByPath(y, p)!.text!
    const now = t.toString()
    applyEditsToYText(t, [{ start: 0, end: now.length, text: fn(now) }])
  })
  await room.flush()
}
const textAt = async (docId: string, p: string) => fileByPath((await app.rooms.get(docId)).doc, p)?.text?.toString() ?? null

const MAIN = '\\documentclass{article}\n\\begin{document}\nIntro line.\nMiddle line.\nLast line.\n\\end{document}\n'

describe('GitHub', () => {
  it('connects a person with a token, refusing one GitHub does not know', async () => {
    const a = await person('Alice')
    expect((await call('/v1/me/github', { token: 'ghp_nobody_0000000000000000' }, a.token)).status).toBe(400)
    const ok = await call('/v1/me/github', { token: 'ghp_alice_000000000000000000' }, a.token)
    expect(ok.body.github.login).toBe('alice')
    const me = await call('/v1/me/github', undefined, a.token)
    expect(JSON.stringify(me.body)).not.toContain('ghp_')
    expect(me.body.github.login).toBe('alice')
  })

  it('imports a repository, pulls GitHub commits merged with edits here, and pushes one commit back', async () => {
    const a = await person('Alice')
    await call('/v1/me/github', { token: 'ghp_alice_000000000000000000' }, a.token)
    const r = new Repo()
    r.writers.add('alice')
    repos.set('alice/paper', r)
    r.edit('main', { 'main.tex': MAIN, 'refs.bib': '@misc{a}\n', '.github/workflows/ci.yml': 'on: push\n' })

    const imp = await call('/v1/projects/github', { repo: 'https://github.com/alice/paper.git' }, a.token)
    expect(imp.status).toBe(200)
    const docId = imp.body.document.id as string
    expect(await textAt(docId, 'main.tex')).toBe(MAIN)
    expect(await textAt(docId, '.github/workflows/ci.yml')).toBeNull()
    let st = (await call(`/v1/docs/${docId}/github`, undefined, a.token)).body
    expect(st.link).toMatchObject({ repo: 'alice/paper', branch: 'main', conflicts: [] })
    expect(st).toMatchObject({ local_changes: 0, remote_moved: false })

    // an edit here, and a different one on GitHub
    await type(docId, a.user.id, 'main.tex', (s) => s.replace('Intro line.', 'Intro line, edited in InkTrace.'))
    r.edit('main', { 'main.tex': MAIN.replace('Last line.', 'Last line, edited on GitHub.'), 'new.tex': 'from github\n' })
    st = (await call(`/v1/docs/${docId}/github`, undefined, a.token)).body
    expect(st).toMatchObject({ local_changes: 1, remote_moved: true })
    // pushing first is refused: GitHub moved
    expect((await call(`/v1/docs/${docId}/github/push`, {}, a.token)).status).toBe(409)
    const pulled = await call(`/v1/docs/${docId}/github/pull`, {}, a.token)
    expect(pulled.body.pulled).toMatchObject({ changed: 2, conflicts: [] })
    const merged = (await textAt(docId, 'main.tex'))!
    expect(merged).toContain('Intro line, edited in InkTrace.')
    expect(merged).toContain('Last line, edited on GitHub.')
    expect(await textAt(docId, 'new.tex')).toBe('from github\n')

    const pushed = await call(`/v1/docs/${docId}/github/push`, { message: 'Tighten the intro' }, a.token)
    expect(pushed.status).toBe(200)
    expect(pushed.body.pushed).toMatchObject({ pushed: true, files: 1 })
    expect(r.read('main', 'main.tex')).toBe(merged)
    expect(r.read('main', '.github/workflows/ci.yml')).toBe('on: push\n')
    const c = r.commits.get(r.refs.get('main')!)!
    expect(c.message).toMatch(/^Tighten the intro\n\nWritten in InkTrace by: Alice/)
    expect(c.author).toEqual({ name: 'ALICE', email: '1+alice@users.noreply.github.com' })
    expect((await call(`/v1/docs/${docId}/github`, undefined, a.token)).body).toMatchObject({ local_changes: 0, remote_moved: false })
    // nothing new: nothing pushed
    expect((await call(`/v1/docs/${docId}/github/push`, {}, a.token)).body.pushed.pushed).toBe(false)

    // a file deleted on GitHub goes here too
    r.edit('main', { 'new.tex': null })
    await call(`/v1/docs/${docId}/github/pull`, {}, a.token)
    expect(await textAt(docId, 'new.tex')).toBeNull()

    // the pull shows in history as a GitHub write
    const hist = (await call(`/v1/docs/${docId}/history`, undefined, a.token)).body.history
    expect(hist.some((h: any) => h.op_id?.startsWith('gh:pull:'))).toBe(true)
  })

  it('keeps the lines both sides changed, lists them, and pushes only once they are settled', async () => {
    const a = await person('Alice')
    await call('/v1/me/github', { token: 'ghp_alice_000000000000000000' }, a.token)
    const r = new Repo()
    r.writers.add('alice')
    repos.set('alice/clash', r)
    r.edit('main', { 'main.tex': MAIN })
    const docId = (await call('/v1/projects/github', { repo: 'alice/clash' }, a.token)).body.document.id as string
    await type(docId, a.user.id, 'main.tex', (s) => s.replace('Middle line.', 'Middle, InkTrace.'))
    r.edit('main', { 'main.tex': MAIN.replace('Middle line.', 'Middle, GitHub.') })
    const pulled = (await call(`/v1/docs/${docId}/github/pull`, {}, a.token)).body
    expect(pulled.pulled.conflicts).toEqual([{ path: 'main.tex', lines: [4] }])
    expect(await textAt(docId, 'main.tex')).toContain('Middle, InkTrace.')
    expect((await call(`/v1/docs/${docId}/github/push`, {}, a.token)).status).toBe(409)
    // take GitHub's version
    const settled = (await call(`/v1/docs/${docId}/github/resolve`, { path: 'main.tex', take: 'theirs' }, a.token)).body
    expect(settled.link.conflicts).toEqual([])
    expect(await textAt(docId, 'main.tex')).toContain('Middle, GitHub.')
    expect((await call(`/v1/docs/${docId}/github/push`, {}, a.token)).body.pushed.pushed).toBe(false)
  })

  it('links an existing project to an empty repository and lets a collaborator push through the link', async () => {
    const a = await person('Alice')
    await call('/v1/me/github', { token: 'ghp_alice_000000000000000000' }, a.token)
    const docId = (await call('/v1/projects', { template: 'sample' }, a.token)).body.document.id as string
    const r = new Repo()
    r.writers.add('alice')
    repos.set('alice/fresh', r)
    // only the owner links, and only to a repository they can write
    const ro = new Repo()
    repos.set('carol/readonly', ro)
    expect((await call(`/v1/docs/${docId}/github/link`, { repo: 'carol/readonly' }, a.token)).status).toBe(403)
    const linked = await call(`/v1/docs/${docId}/github/link`, { repo: 'alice/fresh', dir: 'paper' }, a.token)
    expect(linked.status).toBe(200)
    expect(linked.body.link).toMatchObject({ repo: 'alice/fresh', dir: 'paper', sha: null })
    const pushed = await call(`/v1/docs/${docId}/github/push`, {}, a.token)
    expect(pushed.status).toBe(200)
    const files = [...r.trees.get(r.commits.get(r.refs.get('main')!)!.tree)!.keys()]
    expect(files.length).toBeGreaterThan(1)
    expect(files.every((f) => f.startsWith('paper/'))).toBe(true)

    // Bob edits the shared project; he has no GitHub of his own, so the push goes through Alice's link
    const b = await person('Bob')
    await store.addMember({ project_id: (await store.getDocument(docId))!.project_id, user_id: b.user.id, role: 'editor', added_by: a.user.id })
    const main = files.find((f) => f.endsWith('main.tex'))!.slice('paper/'.length)
    await type(docId, b.user.id, main, (s) => s + '% Bob was here\n')
    expect((await call(`/v1/docs/${docId}/github/unlink`, {}, b.token)).status).toBe(403)
    const viaLink = await call(`/v1/docs/${docId}/github/push`, { message: 'Bob’s note' }, b.token)
    expect(viaLink.status).toBe(200)
    const c = r.commits.get(r.refs.get('main')!)!
    expect(c.author).toBeUndefined()
    expect(c.message).toContain('Written in InkTrace by: Bob')
    expect(c.message).toContain("through alice's link")
    expect(r.read('main', 'paper/' + main)).toContain('% Bob was here')
  })
})
