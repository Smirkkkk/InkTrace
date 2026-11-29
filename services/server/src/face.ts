/**
 * Face verification for signing and sealing.
 *
 * Each person enrols a reference photo once (with consent). Every signature
 * or seal then needs a fresh camera photo: exactly one clear face, matched
 * against the enrolled face with OpenCV SFace (cosine similarity). Photos
 * are evidence: kept outside project files, linked from the signing record.
 * The analysis runs in the same sandbox as compiles (no network, read-only).
 *
 * Not done here: liveness (a printed photo or a screen could pass).
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { TexToolchain } from './tex'
import { L, type LocalMsg } from './i18n'

export interface FaceAnalysis {
  width: number
  height: number
  faces: Array<{ box: [number, number, number, number]; score: number }>
  embedding?: number[]
  sharpness?: number
  brightness?: number
  error?: string
}

export interface FaceCheck {
  ok: boolean
  reason?: LocalMsg
  analysis: FaceAnalysis
}

/** OpenCV's recommended SFace cosine threshold is 0.363; signing uses a stricter one. */
export const MATCH_THRESHOLD = 0.42

export interface FaceVerifier {
  analyze(image: Buffer): Promise<FaceAnalysis>
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

/** Is this a usable photo of one person? */
export function checkPhoto(a: FaceAnalysis): FaceCheck {
  if (a.error) return { ok: false, reason: L('照片读不出来，请重新拍'), analysis: a }
  const clear = a.faces.filter((f) => f.score >= 0.8)
  if (!clear.length) return { ok: false, reason: L('没有检测到人脸：请正对摄像头，光线充足'), analysis: a }
  if (clear.length > 1) return { ok: false, reason: L('画面里有不止一张脸：签署时只能有本人'), analysis: a }
  const [, , w, h] = clear[0].box
  if (Math.min(w, h) < Math.min(a.width, a.height) * 0.18 || Math.min(w, h) < 72) return { ok: false, reason: L('脸太小：请靠近摄像头'), analysis: a }
  if ((a.sharpness ?? 0) < 12) return { ok: false, reason: L('照片太模糊：请保持不动再拍'), analysis: a }
  if ((a.brightness ?? 128) < 35) return { ok: false, reason: L('太暗了：请到光线好一点的地方'), analysis: a }
  if ((a.brightness ?? 128) > 235) return { ok: false, reason: L('太亮了：请避开强光'), analysis: a }
  if (!a.embedding?.length) return { ok: false, reason: L('没能提取人脸特征，请重新拍'), analysis: a }
  return { ok: true, analysis: a }
}

export class OpenCvFace implements FaceVerifier {
  constructor(
    private tex: TexToolchain,
    private cfg: { python: string; models: string; script: string; dataDir: string },
  ) {}

  async analyze(image: Buffer): Promise<FaceAnalysis> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'face-' + randomBytes(6).toString('hex'))
    await mkdir(jobDir, { recursive: true })
    try {
      const file = path.join(jobDir, 'photo')
      await writeFile(file, image)
      const venv = path.resolve(path.dirname(this.cfg.python), '..')
      const r = await this.tex.run(this.cfg.python, ['-I', this.cfg.script, file], {
        jobDir,
        cwd: jobDir,
        timeoutMs: 30_000,
        env: { INKTRACE_FACE_MODELS: this.cfg.models, OMP_NUM_THREADS: '2', PYTHONNOUSERSITE: '1' },
        ro: [venv, this.cfg.models, path.dirname(this.cfg.script)],
      })
      const line = r.stdout.trim().split('\n').pop() ?? ''
      try {
        return JSON.parse(line) as FaceAnalysis
      } catch {
        throw new Error(`face analysis failed: ${(r.stderr || r.stdout).slice(-300)}`)
      }
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }
}
