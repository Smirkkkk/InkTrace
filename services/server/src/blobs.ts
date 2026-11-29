/** Content-addressed store for binary project files (images, PDFs, fonts). */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export class BlobStore {
  constructor(private dir: string) {}

  file(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('bad blob id')
    return path.join(this.dir, sha256.slice(0, 2), sha256)
  }

  has(sha256: string): boolean {
    return existsSync(this.file(sha256))
  }

  async put(bytes: Buffer | Uint8Array): Promise<{ sha256: string; bytes: number }> {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const target = this.file(sha256)
    if (!existsSync(target)) {
      await mkdir(path.dirname(target), { recursive: true })
      const tmp = target + '.' + process.pid + '.tmp'
      await writeFile(tmp, bytes)
      await rename(tmp, target)
    }
    return { sha256, bytes: bytes.length }
  }

  get(sha256: string): Promise<Buffer> {
    return readFile(this.file(sha256))
  }
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', eps: 'application/postscript', ps: 'application/postscript', tif: 'image/tiff', tiff: 'image/tiff',
  emf: 'image/emf', wmf: 'image/wmf', bmp: 'image/bmp', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export function mimeOf(p: string): string {
  const ext = p.split('.').pop()?.toLowerCase() ?? ''
  return MIME[ext] ?? 'application/octet-stream'
}
