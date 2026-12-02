/**
 * "My connections". GitHub: a person's account, so projects can sync with a
 * repository. And the agent, which is each person's own, two ways:
 *   - the agent on their computer, using what that machine has (Claude Code,
 *     Codex, Ollama), signed in with a personal token shown here once;
 *   - their API keys (Anthropic, OpenAI, OpenRouter, or any OpenAI-compatible
 *     service), sealed on the server and used only for their own requests.
 */
import { api, ApiError } from './api'
import { DESKTOP_DOWNLOAD, connectThisComputer, desktop, untilOnline, type DesktopAgent } from './desktop'
import { confirmDialog, esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

interface KeyView {
  id: string
  provider: string
  name: string
  label: string
  vendor: string
  last4: string
  models: Array<{ id: string; name: string }>
}
interface LocalView {
  online: boolean
  host: string | null
  last_seen_at: string | null
  sources: Array<{ name: string; available: boolean; models: Array<{ id: string; name: string; available?: boolean }> }>
}

/** Sign in on GitHub's website; GitHub sends the person back to `then` with ?github=connected|denied|failed. */
export async function connectGithubWeb(then: string) {
  const { url } = await api<{ url: string }>('/v1/me/github/authorize', { then })
  location.href = url
}

/** In the desktop app: its agent, which runs here in the background. */
function desktopSection(a: DesktopAgent, models: string[]) {
  const state =
    a.state === 'connected'
      ? `<span class="chip ok sm"><span class="dot"></span>${tr('已连接')}</span> ${esc(a.host)}`
      : a.state === 'paused'
        ? `<span class="chip sm">${tr('已暂停')}</span>`
        : a.state === 'starting'
          ? `<span class="chip sm">${tr('正在连接这台电脑上的 agent…')}</span>`
          : a.state === 'error' && a.code === 'token_refused'
            ? `<span class="chip warn sm">${tr('需要重新连接')}</span>`
            : a.state === 'error' && a.code === 'stopped' && (a.failures ?? 2) < 2
              ? `<span class="chip sm">${tr('正在重新启动这台电脑上的 agent…')}</span>`
              : a.state === 'error' && a.code === 'stopped'
                ? `<span class="chip warn sm">${tr('这台电脑上的 agent 一启动就退出')}</span><br><span class="muted small">${tr('不是网络的问题：应用会自动重试。如果一直这样，请更新到最新的桌面应用。')}</span>`
                : a.state === 'error' && (a.code === 'missing' || a.code === 'spawn')
                  ? `<span class="chip warn sm">${tr('这台电脑上的 agent 启动不了')}</span>${a.message ? `<br><span class="muted small">${esc(a.message)}</span>` : ''}`
                  : a.state === 'error'
                    ? `<span class="chip warn sm">${tr('连不上服务器')}</span>`
                    : `<span class="chip sm">${tr('还没有连接')}</span>`
  const connect = !a.has_token || a.code === 'token_refused'
  return `<section class="mine-sec">
      <h4>${icon('laptop')}${tr('这台电脑上的 agent')}</h4>
      <p>${state}</p>
      ${a.state === 'connected' && models.length ? `<p class="muted small">${esc(models.join(' · '))}</p>` : ''}
      <p class="muted small">${tr('InkTrace 桌面应用在后台运行 agent：关掉窗口也不会停，托盘图标里可以暂停或退出。')}</p>
      <div class="share-row">${
        connect
          ? `<button class="btn sm primary" data-desk-connect>${icon('laptop')}${tr('用这台电脑上的 agent')}</button>`
          : `${a.paused ? `<button class="btn sm primary" data-desk-pause="0">${tr('继续')}</button>` : `<button class="btn sm" data-desk-pause="1">${tr('暂停')}</button>`}<button class="btn sm ghost" data-desk-off>${tr('断开')}</button>`
      }</div>
    </section>`
}

/** `focus` 'keys': opened from "add your own API key", so it starts at that form. */
export function myModelsDialog(onChange?: () => void, focus: 'keys' | null = null) {
  const { root, close } = modal(tr('我的连接'), `<div class="mine"><p class="muted">${tr('加载中…')}</p></div>`)
  const box = root.querySelector<HTMLElement>('.mine')!
  let token: string | null = null
  let device: { handle: string; user_code: string; verification_uri: string; interval: number } | null = null
  let polling = 0

  const render = async () => {
    const [{ keys }, { agent }, gh, here] = await Promise.all([
      api<{ keys: KeyView[] }>('/v1/me/keys'),
      api<{ agent: LocalView | null }>('/v1/me/agent'),
      api<{ github: { login: string; name: string | null } | null; device: boolean; web?: boolean }>('/v1/me/github'),
      desktop ? desktop.status().catch(() => null) : Promise.resolve(null),
    ])
    const cmd = token ? `npm run agent -- --server ${location.origin} --token ${token}` : ''
    const models = (agent?.sources ?? []).filter((s) => s.available).map((s) => `${s.name}${s.models.length ? ` (${s.models.filter((m) => m.id && m.available !== false).map((m) => m.name || m.id).slice(0, 4).join(', ')})` : ''}`)
    box.innerHTML = `
      <p class="muted small">${tr('agent 用的是你自己的模型：你电脑上的 Claude Code、Codex、Ollama，或者你自己的 API key。服务器不替你付费，也不用别人的账户。')}</p>

      ${here ? desktopSection(here, models) : `<section class="mine-sec">
        <h4>${icon('laptop')}${tr('我电脑上的 agent')}</h4>
        ${agent
          ? `<p>${agent.online ? `<span class="chip ok sm"><span class="dot"></span>${tr('已连接')}</span> ${esc(agent.host ?? '')}` : `<span class="chip sm">${tr('没有连上')}</span> ${tr('最近一次：{0}', agent.last_seen_at ? new Date(agent.last_seen_at).toLocaleString() : tr('还没有'))}`}</p>
             ${models.length ? `<p class="muted small">${esc(models.join(' · '))}</p>` : ''}`
          : `<p class="muted small">${tr('还没有连接过。')}</p>`}
        <ol class="mine-steps small">
          <li>${tr('在你的电脑上装好 Node 22，并登录 Claude Code（或 Codex、Ollama），然后：')}<pre class="cmd">git clone https://github.com/XuweiyiChen/InkTrace.git
cd InkTrace &amp;&amp; npm install</pre></li>
          <li>${tr('生成连接令牌，在 InkTrace 目录里运行显示的命令。令牌只显示这一次；电脑开着、命令在跑，agent 就在线。')}</li>
        </ol>
        ${cmd ? `<div class="cmd-row"><pre class="cmd" id="agent-cmd">${esc(cmd)}</pre><button class="btn sm" data-copy>${tr('复制')}</button></div>` : ''}
        <div class="share-row">
          <button class="btn sm primary" data-token>${icon('key')}${agent ? tr('重新生成令牌') : tr('生成连接令牌')}</button>
          ${agent ? `<button class="btn sm ghost" data-revoke>${tr('断开')}</button>` : ''}
        </div>
      </section>`}
      ${here ? '' : `<p class="muted small mine-app">${icon('download')}${tr('或者下载 InkTrace 桌面应用：它自带 agent，打开就能用你电脑上的 Claude Code，不用敲命令。')} <a href="${DESKTOP_DOWNLOAD}" target="_blank" rel="noopener">${tr('下载桌面应用')}</a></p>`}

      <section class="mine-sec">
        <h4>${icon('git')}GitHub</h4>
        ${gh.github
          ? `<p><span class="chip ok sm"><span class="dot"></span>${tr('已连接')}</span> <b>${esc(gh.github.login)}</b>${gh.github.name ? ` <span class="muted small">${esc(gh.github.name)}</span>` : ''} <button class="btn sm ghost" data-gh-off>${tr('断开')}</button></p>
             <p class="muted small">${tr('在项目顶栏点 GitHub，就能连接仓库、拉取和推送。')}</p>`
          : `<p class="muted small">${tr('连接后，项目可以和一个 GitHub 仓库同步：拉取 GitHub 上的提交，把这里的修改推送成一次提交。项目成员就像仓库的协作者。')}</p>
             ${gh.web ? `<div class="share-row"><button class="btn sm primary" data-gh-web>${icon('git')}${tr('连接 GitHub')}</button></div><p class="muted small">${tr('会跳到 GitHub 确认授权，然后回到这里。')}</p><details class="gh-other"><summary class="muted small">${tr('其他方式')}</summary>` : ''}
             ${gh.device
               ? device
                 ? `<div class="gh-code"><p>${tr('打开 {0}，输入这个代码：', `<a href="${esc(device.verification_uri)}" target="_blank" rel="noopener">${esc(device.verification_uri.replace(/^https:\/\//, ''))}</a>`)}</p><div class="cmd-row"><pre class="cmd big" id="gh-user-code">${esc(device.user_code)}</pre><button class="btn sm" data-gh-copy>${tr('复制')}</button></div><p class="muted small">${tr('在 GitHub 上确认之后，这里会自动连上。')}</p></div>`
                 : `<div class="share-row"><button class="btn sm primary" data-gh-device>${icon('git')}${tr('用 GitHub 登录')}</button></div><p class="muted small">${tr('或者粘贴一个 token：')}</p>`
               : ''}
             <form class="mine-add" id="gh-form">
               <label class="lbl">GitHub token<input class="field" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required></label>
               <p class="muted small">${tr('在 GitHub 生成一个细粒度 token：选要同步的仓库，权限给 Contents 读写（新建仓库再加 Administration）。也可以用勾选 repo 的经典 token。token 加密保存，只用于你的同步。')} <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">${tr('去生成')}</a></p>
               <button class="btn primary sm" type="submit">${icon('git')}${tr('连接 GitHub')}</button>
             </form>${gh.web ? '</details>' : ''}`}
      </section>

      <section class="mine-sec" id="mine-keys">
        <h4>${icon('key')}${tr('我的 API key')}</h4>
        <ul class="mine-keys">${keys
          .map((k) => `<li><b>${esc(k.name)}</b>${k.label ? ` · ${esc(k.label)}` : ''} <span class="muted small">····${esc(k.last4)} · ${tr('{0} 个模型', k.models.length)}${k.vendor ? ` · ${esc(tr('文字发给 {0}', k.vendor))}` : ''}</span><button class="btn sm ghost" data-del="${esc(k.id)}" title="${tr('删除')}">${icon('trash')}</button></li>`)
          .join('') || `<li class="muted small">${tr('还没有 key。')}</li>`}</ul>
        <form class="mine-add" id="key-form">
          <div class="grid2">
            <label class="lbl">${tr('服务商')}<select class="field" name="provider">
              <option value="anthropic">Anthropic API</option>
              <option value="openai">OpenAI API</option>
              <option value="openrouter">OpenRouter</option>
              <option value="compatible">${tr('兼容 OpenAI 的服务')}</option>
            </select></label>
            <label class="lbl">${tr('名字（可选）')}<input class="field" name="label" maxlength="40" placeholder="${tr('例如：组里的 key')}"></label>
          </div>
          <label class="lbl">API key<input class="field" name="key" type="password" autocomplete="off" spellcheck="false" required></label>
          <label class="lbl" data-for="compatible" hidden>${tr('服务地址')}<input class="field" name="base_url" placeholder="https://example.org/v1"></label>
          <label class="lbl">${tr('模型（可选，用逗号分开；OpenRouter 建议填写）')}<input class="field" name="models" placeholder="claude-opus-5-5, gpt-6-astra"></label>
          <p class="muted small">${tr('key 加密保存在服务器上，只用于你自己发出的请求，之后不会再显示。保存时会用它列一次模型，确认能用。')}</p>
          <button class="btn primary sm" type="submit">${icon('plus')}${tr('添加 key')}</button>
        </form>
      </section>`
    const ghForm = box.querySelector<HTMLFormElement>('#gh-form')
    if (ghForm)
      ghForm.onsubmit = async (e) => {
        e.preventDefault()
        const btn = ghForm.querySelector<HTMLButtonElement>('button[type=submit]')!
        btn.disabled = true
        try {
          const r = await api<{ github: { login: string } }>('/v1/me/github', { token: new FormData(ghForm).get('token') })
          toast(tr('已连接 GitHub：{0}', r.github.login))
          onChange?.()
          await render()
        } catch (err) {
          btn.disabled = false
          toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)
        }
      }
    const form = box.querySelector<HTMLFormElement>('#key-form')!
    const sel = form.querySelector<HTMLSelectElement>('select[name=provider]')!
    const paintUrl = () => ((box.querySelector<HTMLElement>('[data-for=compatible]')!.hidden = sel.value !== 'compatible'))
    sel.onchange = paintUrl
    paintUrl()
    if (focus === 'keys') {
      focus = null
      box.querySelector('#mine-keys')?.scrollIntoView({ block: 'start' })
      form.querySelector<HTMLInputElement>('input[name=key]')?.focus({ preventScroll: true })
    }
    form.onsubmit = async (e) => {
      e.preventDefault()
      const f = new FormData(form)
      const btn = form.querySelector<HTMLButtonElement>('button[type=submit]')!
      btn.disabled = true
      btn.textContent = tr('正在检查这把 key…')
      try {
        await api('/v1/me/keys', { provider: f.get('provider'), label: f.get('label'), key: f.get('key'), base_url: f.get('base_url'), models: f.get('models') })
        toast(tr('已添加。在 agent 的模型菜单里就能选它。'))
        onChange?.()
        await render()
      } catch (err) {
        btn.disabled = false
        btn.innerHTML = `${icon('plus')}${tr('添加 key')}`
        toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)
      }
    }
  }

  box.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    try {
      if (t.closest('[data-token]')) {
        token = (await api<{ token: string }>('/v1/me/agent/token', {})).token
        await render()
        onChange?.()
      } else if (t.closest('[data-revoke]')) {
        await api('/v1/me/agent/revoke', {})
        token = null
        await render()
        onChange?.()
      } else if (t.closest('[data-gh-off]')) {
        if (!(await confirmDialog(tr('断开 GitHub？已连接的项目会改用连接人的账号同步。'), tr('断开')))) return
        await api('/v1/me/github/disconnect', {})
        await render()
        onChange?.()
      } else if (t.closest('[data-desk-connect]')) {
        const b = t.closest<HTMLButtonElement>('[data-desk-connect]')!
        b.disabled = true
        b.textContent = tr('正在连接这台电脑上的 agent…')
        await connectThisComputer()
        if (await untilOnline()) toast(tr('这台电脑上的 agent 已连接'))
        await render()
        onChange?.()
      } else if (t.closest('[data-desk-pause]')) {
        await desktop!.pause(t.closest<HTMLElement>('[data-desk-pause]')!.dataset.deskPause === '1')
        await render()
        onChange?.()
      } else if (t.closest('[data-desk-off]')) {
        await desktop!.disconnect()
        await render()
        onChange?.()
      } else if (t.closest('[data-gh-web]')) {
        await connectGithubWeb(location.pathname + location.search)
      } else if (t.closest('[data-gh-device]')) {
        device = await api('/v1/me/github/device', {})
        await render()
        window.open(device!.verification_uri, '_blank', 'noopener')
        const mine = ++polling
        const tick = async () => {
          if (mine !== polling || !device || !root.isConnected) return
          try {
            const r = await api<{ pending?: boolean; github?: { login: string } }>('/v1/me/github/device/poll', { handle: device.handle })
            if (r.github) {
              device = null
              toast(tr('已连接 GitHub：{0}', r.github.login))
              onChange?.()
              return void (await render())
            }
            setTimeout(tick, Math.max(5, device.interval) * 1000)
          } catch (err) {
            device = null
            await render()
            toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)
          }
        }
        setTimeout(tick, Math.max(5, device!.interval) * 1000)
      } else if (t.closest('[data-gh-copy]')) {
        await navigator.clipboard.writeText(device?.user_code ?? '')
        toast(tr('已复制'))
      } else if (t.closest('[data-copy]')) {
        await navigator.clipboard.writeText(box.querySelector('#agent-cmd')?.textContent ?? '')
        toast(tr('已复制'))
      } else {
        const del = t.closest<HTMLElement>('[data-del]')
        if (del && (await confirmDialog(tr('删除这把 key？'), tr('删除')))) {
          await api(`/v1/me/keys/${encodeURIComponent(del.dataset.del!)}/delete`, {})
          await render()
          onChange?.()
        }
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  })
  render().catch((err) => (box.innerHTML = `<p class="warn">${esc(String((err as Error).message ?? err))}</p>`))
  return { close }
}
