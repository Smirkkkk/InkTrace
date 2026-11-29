/**
 * Signature dialog: draw, type or upload a signature (or a seal image) and
 * get back a trimmed PNG with a transparent background.
 */
import { esc, icon, modal } from './ui'
import { tr } from './i18n'

const KEY = 'inktrace.signature'
const INKS: Array<[string, string]> = [
  ['#111111', tr('黑')],
  ['#1739c9', tr('蓝')],
  ['#c4161c', tr('红')],
]
const FONTS: Array<[string, string]> = [
  ['"STXingkai", "Xingkai SC", "KaiTi", "Kaiti SC", "STKaiti", cursive', tr('行楷')],
  ['"Kaiti SC", "KaiTi", "STKaiti", serif', tr('楷体')],
  ['"Snell Roundhand", "Zapfino", "Brush Script MT", "Segoe Script", cursive', 'Script'],
]

export interface SignOptions {
  title: string
  kind: 'sign' | 'seal'
  name: string
}

export function signatureDialog(opts: SignOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const saved = (() => {
      try {
        return localStorage.getItem(KEY)
      } catch {
        return null
      }
    })()
    const m = modal(
      opts.title,
      `<div class="sig">
        <div class="seg sig-tabs" role="group">
          <button type="button" data-mode="draw" aria-pressed="${opts.kind !== 'seal'}">${icon('edit')}${tr('手写')}</button>
          <button type="button" data-mode="type" aria-pressed="false">${icon('tex')}${tr('输入姓名')}</button>
          <button type="button" data-mode="upload" aria-pressed="${opts.kind === 'seal'}">${icon('upload')}${tr('上传图片')}</button>
        </div>
        <div class="sig-pad"><canvas width="560" height="200"></canvas><span class="sig-line"></span><span class="sig-hint">${tr('在这里手写签名')}</span></div>
        <div class="sig-row" data-for="draw">
          <span class="muted small">${tr('墨水')}</span>${INKS.map(([c, n], i) => `<button type="button" class="ink${i === 0 ? ' on' : ''}" data-ink="${c}" style="--c:${c}" title="${n}"></button>`).join('')}
          <span class="grow"></span><button type="button" class="btn ghost sm" data-clear>${icon('undo')}${tr('清除')}</button>
        </div>
        <div class="sig-row" data-for="type" hidden>
          <input class="field" data-name value="${esc(opts.name)}" maxlength="20" placeholder="${tr('你的姓名')}">
          <select class="field" data-font>${FONTS.map(([f, n]) => `<option value='${esc(f)}'>${n}</option>`).join('')}</select>
        </div>
        <div class="sig-row" data-for="upload" hidden>
          <label class="btn sm">${icon('upload')}${tr('选择图片')}<input type="file" accept="image/png,image/jpeg,image/webp" data-file hidden></label>
          <label class="muted small sig-check"><input type="checkbox" data-white checked>${tr('去掉白色背景')}</label>
          <span class="muted small">${opts.kind === 'seal' ? tr('上传印章扫描件或电子印章图片') : tr('上传签名照片或扫描件')}</span>
        </div>
        <div class="sig-row">
          ${saved ? `<button type="button" class="btn ghost sm" data-saved>${icon('history')}${tr('使用上次的签名')}</button>` : ''}
          <label class="muted small sig-check"><input type="checkbox" data-remember ${saved ? 'checked' : ''}>${tr('记住这个签名（只保存在本机浏览器）')}</label>
        </div>
        <p class="muted small" style="margin:0">${tr('签字后，签名图片写入源稿并记在你的名下；系统同时记录签署人、时间和当时的文档版本。这不等于带数字证书的电子签名。')}</p>
      </div>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" data-ok>${icon('check')}${opts.kind === 'seal' ? tr('盖章') : tr('确认签字')}</button>`,
    )
    const root = m.root
    const canvas = root.querySelector('canvas')!
    const ctx = canvas.getContext('2d')!
    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    canvas.width = 560 * dpr
    canvas.height = 200 * dpr
    ctx.scale(dpr, dpr)
    let mode: 'draw' | 'type' | 'upload' = opts.kind === 'seal' ? 'upload' : 'draw'
    let ink = INKS[0][0]
    let dirty = false
    let done = false
    const hint = root.querySelector<HTMLElement>('.sig-hint')!
    const clear = () => {
      ctx.clearRect(0, 0, 560, 200)
      dirty = false
      hint.hidden = false
    }
    const finish = (v: string | null) => {
      if (done) return
      done = true
      m.close()
      resolve(v)
    }
    // the modal's own close (scrim, Esc, ✕) resolves null
    new MutationObserver((_, obs) => {
      if (!root.isConnected) {
        obs.disconnect()
        finish(null)
      }
    }).observe(document.body, { childList: true })

    const setMode = (md: typeof mode) => {
      mode = md
      root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === md)))
      root.querySelectorAll<HTMLElement>('[data-for]').forEach((r) => (r.hidden = r.dataset.for !== md))
      hint.textContent = md === 'draw' ? tr('在这里手写签名') : md === 'type' ? '' : tr('选择一张图片')
      clear()
      if (md === 'type') drawTyped()
    }
    root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode as typeof mode)))

    // ---- draw
    let last: { x: number; y: number; t: number; w: number } | null = null
    const pos = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect()
      return { x: ((e.clientX - r.left) / r.width) * 560, y: ((e.clientY - r.top) / r.height) * 200 }
    }
    canvas.addEventListener('pointerdown', (e) => {
      if (mode !== 'draw') return
      canvas.setPointerCapture(e.pointerId)
      const p = pos(e)
      last = { ...p, t: e.timeStamp, w: 2.6 }
      hint.hidden = true
    })
    canvas.addEventListener('pointermove', (e) => {
      if (mode !== 'draw' || !last) return
      const p = pos(e)
      const dist = Math.hypot(p.x - last.x, p.y - last.y)
      if (dist < 0.8) return
      const speed = dist / Math.max(1, e.timeStamp - last.t)
      const w = Math.max(1.2, Math.min(4.2, (e.pressure && e.pointerType === 'pen' ? e.pressure * 5 : 3.6 - speed * 1.6) * 0.6 + last.w * 0.4))
      ctx.strokeStyle = ink
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.lineWidth = w
      ctx.beginPath()
      ctx.moveTo(last.x, last.y)
      ctx.quadraticCurveTo(last.x, last.y, (last.x + p.x) / 2, (last.y + p.y) / 2)
      ctx.lineTo(p.x, p.y)
      ctx.stroke()
      last = { ...p, t: e.timeStamp, w }
      dirty = true
    })
    const up = () => (last = null)
    canvas.addEventListener('pointerup', up)
    canvas.addEventListener('pointercancel', up)
    root.querySelectorAll<HTMLButtonElement>('[data-ink]').forEach(
      (b) =>
        (b.onclick = () => {
          ink = b.dataset.ink!
          root.querySelectorAll('[data-ink]').forEach((x) => x.classList.toggle('on', x === b))
          if (mode === 'type') drawTyped()
        }),
    )
    root.querySelector<HTMLButtonElement>('[data-clear]')!.onclick = clear

    // ---- type
    const nameIn = root.querySelector<HTMLInputElement>('[data-name]')!
    const fontIn = root.querySelector<HTMLSelectElement>('[data-font]')!
    function drawTyped() {
      ctx.clearRect(0, 0, 560, 200)
      const name = nameIn.value.trim()
      if (!name) return void (dirty = false)
      let size = 96
      ctx.font = `${size}px ${fontIn.value}`
      while (ctx.measureText(name).width > 500 && size > 30) ctx.font = `${(size -= 4)}px ${fontIn.value}`
      ctx.fillStyle = ink
      ctx.textAlign = 'center'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(name, 280, 140)
      dirty = true
      hint.hidden = true
    }
    nameIn.addEventListener('input', drawTyped)
    fontIn.addEventListener('change', drawTyped)

    // ---- upload
    const white = root.querySelector<HTMLInputElement>('[data-white]')!
    const loadImage = (src: string) =>
      new Promise<HTMLImageElement>((ok, bad) => {
        const img = new Image()
        img.onload = () => ok(img)
        img.onerror = bad
        img.src = src
      })
    const drawImage = async (src: string, removeWhite: boolean) => {
      const img = await loadImage(src)
      ctx.clearRect(0, 0, 560, 200)
      const k = Math.min(540 / img.width, 190 / img.height, 1.5)
      const w = img.width * k
      const h = img.height * k
      ctx.drawImage(img, (560 - w) / 2, (200 - h) / 2, w, h)
      if (removeWhite) {
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = data.data
        for (let i = 0; i < d.length; i += 4) {
          const lum = (d[i] + d[i + 1] + d[i + 2]) / 3
          if (lum > 225) d[i + 3] = 0
          else if (lum > 190) d[i + 3] = Math.round(d[i + 3] * ((225 - lum) / 35))
        }
        ctx.putImageData(data, 0, 0)
      }
      dirty = true
      hint.hidden = true
    }
    let uploaded: string | null = null
    root.querySelector<HTMLInputElement>('[data-file]')!.onchange = (e) => {
      const f = (e.target as HTMLInputElement).files?.[0]
      if (!f) return
      const r = new FileReader()
      r.onload = () => {
        uploaded = String(r.result)
        drawImage(uploaded, white.checked).catch(() => (hint.textContent = tr('这张图片读不出来')))
      }
      r.readAsDataURL(f)
    }
    white.onchange = () => uploaded && drawImage(uploaded, white.checked)
    root.querySelector<HTMLButtonElement>('[data-saved]')?.addEventListener('click', () => {
      setMode('upload')
      drawImage(saved!, false)
    })

    // ---- export: trim to the ink, keep a little margin
    const exportPng = (): string | null => {
      if (!dirty) return null
      const { width, height } = canvas
      const d = ctx.getImageData(0, 0, width, height).data
      let x0 = width
      let y0 = height
      let x1 = -1
      let y1 = -1
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          if (d[(y * width + x) * 4 + 3] > 12) {
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y
          }
      if (x1 < 0) return null
      const pad = Math.round(6 * dpr)
      x0 = Math.max(0, x0 - pad)
      y0 = Math.max(0, y0 - pad)
      x1 = Math.min(width - 1, x1 + pad)
      y1 = Math.min(height - 1, y1 + pad)
      const out = document.createElement('canvas')
      out.width = x1 - x0 + 1
      out.height = y1 - y0 + 1
      out.getContext('2d')!.drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height)
      return out.toDataURL('image/png')
    }
    root.querySelector<HTMLButtonElement>('[data-ok]')!.onclick = () => {
      const png = exportPng()
      if (!png) {
        hint.hidden = false
        hint.textContent = mode === 'draw' ? tr('还没有签名') : mode === 'type' ? tr('请输入姓名') : tr('请先选择图片')
        return
      }
      try {
        if (root.querySelector<HTMLInputElement>('[data-remember]')!.checked) localStorage.setItem(KEY, png)
        else localStorage.removeItem(KEY)
      } catch {
        /* storage full or private mode */
      }
      finish(png)
    }
    setMode(mode)
  })
}
