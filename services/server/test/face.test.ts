/**
 * The real OpenCV face pipeline. Runs only where it is installed:
 *   INKTRACE_FACE_PYTHON, INKTRACE_FACE_MODELS, and INKTRACE_FACE_SAMPLES (a directory with
 *   selfie.jpg and selfie2.jpg of one person, and noface.png). Photos are not part of the repo.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TexToolchain } from '../src/tex'
import { MATCH_THRESHOLD, OpenCvFace, checkPhoto, cosine } from '../src/face'
import { render } from '../src/i18n'

const py = process.env.INKTRACE_FACE_PYTHON
const models = process.env.INKTRACE_FACE_MODELS
const samples = process.env.INKTRACE_FACE_SAMPLES
const ready = !!(py && models && samples && existsSync(path.join(samples, 'selfie.jpg')))

describe.skipIf(!ready)('OpenCV face verification', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'inktrace-face-'))
  const tex = new TexToolchain({ texBin: null, pandoc: 'pandoc', sandbox: existsSync('/usr/bin/bwrap') ? 'bwrap' : 'none', dataDir, assetsDir: dataDir, log: () => {} })
  const face = new OpenCvFace(tex, { python: py!, models: models!, script: fileURLToPath(new URL('../face/face.py', import.meta.url)), dataDir })

  it('finds one clear face, matches the same person, and rejects a photo without a face', async () => {
    const a = await face.analyze(readFileSync(path.join(samples!, 'selfie.jpg')))
    const b = await face.analyze(readFileSync(path.join(samples!, 'selfie2.jpg')))
    expect(checkPhoto(a)).toMatchObject({ ok: true })
    expect(checkPhoto(b)).toMatchObject({ ok: true })
    expect(cosine(a.embedding!, b.embedding!)).toBeGreaterThan(MATCH_THRESHOLD)
    const none = await face.analyze(readFileSync(path.join(samples!, 'noface.png')))
    const r = checkPhoto(none)
    expect(r.ok).toBe(false)
    expect(String(r.reason)).toContain('没有检测到人脸')
    expect(render(r.reason!, 'en')).not.toBe('')
  }, 60_000)
})
