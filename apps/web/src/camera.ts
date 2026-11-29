/** Take one photo with the front camera: preview, capture, retake, confirm. Returns a JPEG data URL. */
import { esc, icon, modal } from './ui'
import { tr } from './i18n'

export interface CaptureOptions {
  title: string
  /** what the photo is for and who will see it */
  note: string
  confirm: string
}

function cameraError(err: unknown): string {
  const name = (err as { name?: string })?.name
  if (!window.isSecureContext) return tr('摄像头只能在 https 或 localhost 下使用')
  if (name === 'NotAllowedError' || name === 'SecurityError') return tr('没有摄像头权限：请在浏览器地址栏旁允许使用摄像头，然后重试')
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return tr('没有找到摄像头')
  if (name === 'NotReadableError') return tr('摄像头被别的程序占用了')
  return tr('打不开摄像头：') + String((err as Error)?.message ?? err)
}

export function captureFace(o: CaptureOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const m = modal(
      o.title,
      `<div class="cam">
        <div class="cam-view"><video playsinline muted autoplay></video><img alt="" hidden><span class="cam-oval"></span><span class="cam-msg">${tr('正在打开摄像头…')}</span></div>
        <p class="muted small" style="margin:0">${esc(o.note)}</p>
      </div>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn" data-retake hidden>${icon('undo')}${tr('重拍')}</button><button class="btn primary" data-shot disabled>${icon('camera')}${tr('拍照')}</button><button class="btn primary" data-ok hidden>${icon('check')}${esc(o.confirm)}</button>`,
    )
    const root = m.root
    const video = root.querySelector('video')!
    const still = root.querySelector('img')!
    const msg = root.querySelector<HTMLElement>('.cam-msg')!
    const shot = root.querySelector<HTMLButtonElement>('[data-shot]')!
    const retake = root.querySelector<HTMLButtonElement>('[data-retake]')!
    const okBtn = root.querySelector<HTMLButtonElement>('[data-ok]')!
    let stream: MediaStream | null = null
    let photo: string | null = null
    let done = false
    const stop = () => stream?.getTracks().forEach((t) => t.stop())
    const finish = (v: string | null) => {
      if (done) return
      done = true
      stop()
      if (root.isConnected) m.close()
      resolve(v)
    }
    new MutationObserver((_, obs) => {
      if (!root.isConnected) {
        obs.disconnect()
        finish(null)
      }
    }).observe(document.body, { childList: true })

    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('no camera API'), { name: window.isSecureContext ? 'NotFoundError' : 'SecurityError' })
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
        if (done) return stop()
        video.srcObject = stream
        await video.play().catch(() => {})
        msg.textContent = tr('正对摄像头，脸放在框里，光线充足')
        shot.disabled = false
      } catch (err) {
        msg.textContent = cameraError(err)
        msg.classList.add('err')
      }
    }
    shot.onclick = () => {
      const w = video.videoWidth || 640
      const h = video.videoHeight || 480
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      c.getContext('2d')!.drawImage(video, 0, 0, w, h)
      photo = c.toDataURL('image/jpeg', 0.92)
      still.src = photo
      still.hidden = false
      video.hidden = true
      msg.textContent = tr('看一下照片是否清楚')
      shot.hidden = true
      retake.hidden = false
      okBtn.hidden = false
    }
    retake.onclick = () => {
      photo = null
      still.hidden = true
      video.hidden = false
      msg.textContent = tr('正对摄像头，脸放在框里，光线充足')
      shot.hidden = false
      retake.hidden = true
      okBtn.hidden = true
    }
    okBtn.onclick = () => photo && finish(photo)
    start()
  })
}
