/**
 * GitHub for a project: link a repository (a branch, maybe a folder of it),
 * pull GitHub's commits in, push what changed here as one commit, and settle
 * the files where both sides changed the same lines. Also: a new project from
 * a repository.
 */
import { api, ApiError } from './api'
import { ago, esc, icon, modal, toast } from './ui'
import { tr } from './i18n'
import { myModelsDialog } from './mymodels'

interface Status {
  link: null | {
    repo: string
    branch: string
    dir: string
    sha: string | null
    synced_at: string | null
    conflicts: Array<{ path: string; lines: number[] }>
    by_login: string | null
    url: string
  }
  me: { login: string; name: string | null } | null
  local_changes?: number
  remote_moved?: boolean
  can_sync?: boolean
  error?: string
}

const fail = (err: unknown) => toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)

/** Where to connect a GitHub account first. */
const connectFirst = () => `<p>${tr('先连接你的 GitHub 账号。')}</p><button class="btn primary sm" data-connect>${icon('git')}${tr('连接 GitHub…')}</button>`

export function githubDialog(opts: { docId: string; owner: boolean; canEdit: boolean; onLocate?: (path: string, line: number) => void; onChange?: (s: Status) => void }) {
  const { root, close } = modal('GitHub', `<div class="gh"><p class="muted">${tr('加载中…')}</p></div>`)
  const box = root.querySelector<HTMLElement>('.gh')!
  let st: Status | null = null
  let busy = false

  const paint = () => {
    if (!st) return
    const s = st
    const l = s.link
    if (!l) {
      box.innerHTML = opts.owner
        ? s.me
          ? `<p class="muted small">${tr('把这个项目和一个 GitHub 仓库连起来：GitHub 上的提交可以拉进来，这里的修改推送成一次提交。项目成员都能同步，就像仓库的协作者；没连 GitHub 的成员用你的账号同步。')}</p>
             <form id="gh-link" class="mine-add">
               <label class="lbl">${tr('仓库')}<input class="field" name="repo" placeholder="owner/name ${tr('或')} https://github.com/owner/name" required></label>
               <div class="grid2">
                 <label class="lbl">${tr('分支（可选）')}<input class="field" name="branch" placeholder="${tr('默认分支')}"></label>
                 <label class="lbl">${tr('文件夹（可选）')}<input class="field" name="dir" placeholder="${tr('整个仓库')}"></label>
               </div>
               <p class="muted small">${tr('仓库是空的就直接推送；已经有文件的话会先拉取，两边都有的文件按行合并。')}</p>
               <button class="btn primary sm" type="submit">${icon('git')}${tr('连接仓库')}</button>
             </form>`
          : connectFirst()
        : `<p class="muted">${tr('这个项目还没有连接 GitHub 仓库。项目所有者可以连接。')}</p>`
      return
    }
    const where = `${esc(l.repo)} · ${esc(l.branch)}${l.dir ? ` · ${esc(l.dir)}/` : ''}`
    const sync = s.can_sync && opts.canEdit
    box.innerHTML = `
      <p class="gh-repo">${icon('git')}<a href="${esc(l.url)}" target="_blank" rel="noopener">${where}</a></p>
      <p class="muted small">${l.synced_at ? tr('上次同步：{0}', esc(ago(l.synced_at))) : tr('还没有同步过')}${l.sha ? ` · <code>${esc(l.sha.slice(0, 7))}</code>` : ''}${l.by_login ? ` · ${tr('由 {0} 连接', esc(l.by_login))}` : ''}</p>
      ${s.error ? `<p class="warn small">${esc(s.error)}</p>` : ''}
      <div class="gh-state">
        <div class="gh-side"><b>${tr('这里')}</b><span>${s.local_changes ? tr('{0} 个文件有改动，还没推送', s.local_changes) : tr('没有未推送的改动')}</span></div>
        <div class="gh-side"><b>GitHub</b><span>${s.remote_moved === undefined ? '—' : s.remote_moved ? tr('有新的提交，可以拉取') : tr('没有新提交')}</span></div>
      </div>
      ${l.conflicts.length
        ? `<div class="gh-conflicts"><p class="warn small">${tr('这些文件两边改了同样的行：保留了这里的版本。看一下，再决定用哪边的。')}</p><ul>${l.conflicts
            .map(
              (c) => `<li><code>${esc(c.path)}</code>${c.lines.length ? ` <span class="muted small">${tr('第 {0} 行', c.lines.join('、'))}</span>` : ''}
                <span class="gh-acts">${c.lines.length && opts.onLocate ? `<button class="link" data-locate="${esc(c.path)}" data-line="${c.lines[0]}">${tr('定位')}</button>` : ''}${sync ? `<button class="link" data-keep="${esc(c.path)}">${tr('保留这里的')}</button><button class="link" data-theirs="${esc(c.path)}">${tr('用 GitHub 的')}</button>` : ''}</span></li>`,
            )
            .join('')}</ul></div>`
        : ''}
      ${sync
        ? `<div class="gh-go">
             <button class="btn sm${s.remote_moved ? ' primary' : ''}" data-pull>${icon('down')}${tr('拉取')}</button>
             <input class="field sm" id="gh-msg" placeholder="${tr('提交说明（可选）')}" maxlength="200">
             <button class="btn primary sm" data-push ${s.local_changes && !l.conflicts.length ? '' : 'disabled'}>${icon('up')}${tr('推送')}</button>
           </div>
           <p class="muted small">${tr('推送前如果 GitHub 上有新提交，需要先拉取。提交说明后面会列出这次写过的人和 agent 任务。')}</p>`
        : !opts.canEdit
          ? `<p class="muted small">${tr('只有能编辑的成员可以同步。')}</p>`
          : connectFirst()}
      ${opts.owner ? `<p class="gh-foot"><button class="link" data-unlink>${tr('断开这个仓库')}</button></p>` : ''}`
  }

  const load = async () => {
    st = await api<Status>(`/v1/docs/${opts.docId}/github`)
    paint()
    opts.onChange?.(st)
  }
  const run = async (fn: () => Promise<Status & Record<string, any>>, done?: (r: any) => void) => {
    if (busy) return
    busy = true
    box.classList.add('busy')
    try {
      const r = await fn()
      st = r
      paint()
      opts.onChange?.(r)
      done?.(r)
    } catch (err) {
      fail(err)
    } finally {
      busy = false
      box.classList.remove('busy')
    }
  }

  box.addEventListener('submit', (e) => {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('#gh-link')
    if (!form) return
    e.preventDefault()
    const f = new FormData(form)
    run(
      () => api(`/v1/docs/${opts.docId}/github/link`, { repo: f.get('repo'), branch: f.get('branch'), dir: f.get('dir') }),
      (r) => toast(r.pulled?.changed ? tr('已连接，拉取了 {0} 个文件', r.pulled.changed) : tr('已连接 {0}', r.link?.repo ?? '')),
    )
  })
  box.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-connect]')) return void myModelsDialog(() => load().catch(fail))
    if (t.closest('[data-pull]'))
      return void run(
        () => api(`/v1/docs/${opts.docId}/github/pull`, {}),
        (r) => toast(r.pulled.conflicts.length ? tr('拉取了 {0} 个文件，{1} 个文件有冲突', r.pulled.changed, r.pulled.conflicts.length) : r.pulled.changed ? tr('拉取了 {0} 个文件', r.pulled.changed) : tr('已经是最新的')),
      )
    if (t.closest('[data-push]'))
      return void run(
        () => api(`/v1/docs/${opts.docId}/github/push`, { message: box.querySelector<HTMLInputElement>('#gh-msg')?.value ?? '' }),
        (r) => toast(r.pushed.pushed ? tr('已推送 {0} 个文件', r.pushed.files) : tr('没有要推送的改动')),
      )
    const keep = t.closest<HTMLElement>('[data-keep]')
    if (keep) return void run(() => api(`/v1/docs/${opts.docId}/github/resolve`, { path: keep.dataset.keep, take: 'ours' }))
    const theirs = t.closest<HTMLElement>('[data-theirs]')
    if (theirs) return void run(() => api(`/v1/docs/${opts.docId}/github/resolve`, { path: theirs.dataset.theirs, take: 'theirs' }))
    const loc = t.closest<HTMLElement>('[data-locate]')
    if (loc) {
      opts.onLocate?.(loc.dataset.locate!, Number(loc.dataset.line ?? 1))
      return close()
    }
    if (t.closest('[data-unlink]') && confirm(tr('断开这个仓库？项目里的文件不变，GitHub 上的也不变。'))) return void run(() => api(`/v1/docs/${opts.docId}/github/unlink`, {}))
  })
  load().catch((err) => (box.innerHTML = `<p class="warn">${esc(err instanceof ApiError ? err.message : String(err))}</p>`))
  return { close }
}

/** A new project from a GitHub repository. */
export function githubImportDialog(open: (projectId: string) => void) {
  const m = modal(
    tr('从 GitHub 导入'),
    `<div class="gh"><p class="muted">${tr('加载中…')}</p></div>`,
  )
  const box = m.root.querySelector<HTMLElement>('.gh')!
  const paint = async () => {
    const { github } = await api<{ github: { login: string } | null }>('/v1/me/github')
    if (!github) {
      box.innerHTML = connectFirst()
      return
    }
    box.innerHTML = `<form id="gh-import" class="mine-add">
        <p class="muted small">${tr('以 {0} 的身份读取。导入后项目会连着这个仓库，可以继续拉取和推送。', esc(github.login))}</p>
        <label class="lbl">${tr('仓库')}<input class="field" name="repo" placeholder="owner/name ${tr('或')} https://github.com/owner/name" required autofocus></label>
        <div class="grid2">
          <label class="lbl">${tr('分支（可选）')}<input class="field" name="branch" placeholder="${tr('默认分支')}"></label>
          <label class="lbl">${tr('文件夹（可选）')}<input class="field" name="dir" placeholder="${tr('整个仓库')}"></label>
        </div>
        <label class="lbl">${tr('项目名称')}<input class="field" name="title" placeholder="${tr('默认使用仓库名')}"></label>
        <button class="btn primary sm" type="submit">${icon('download')}${tr('导入')}</button>
      </form>`
  }
  box.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-connect]')) myModelsDialog(() => paint().catch(fail))
  })
  box.addEventListener('submit', async (e) => {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('#gh-import')
    if (!form) return
    e.preventDefault()
    const btn = form.querySelector<HTMLButtonElement>('button[type=submit]')!
    btn.disabled = true
    btn.textContent = tr('正在从 GitHub 读取…')
    const f = new FormData(form)
    try {
      const r = await api('/v1/projects/github', { repo: f.get('repo'), branch: f.get('branch'), dir: f.get('dir'), title: f.get('title') })
      m.close()
      open(r.project.id)
    } catch (err) {
      btn.disabled = false
      btn.innerHTML = `${icon('download')}${tr('导入')}`
      fail(err)
    }
  })
  paint().catch(fail)
}
