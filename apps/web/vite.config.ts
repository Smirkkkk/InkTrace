import { cpSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'

/** pdf.js needs its CMaps (CJK fonts), standard fonts and wasm decoders as static files. */
function pdfjsAssets(): Plugin {
  const copy = (outDir: string) => {
    const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
    for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
      const from = path.join(root, dir)
      if (existsSync(from)) cpSync(from, path.join(outDir, 'pdfjs', dir), { recursive: true })
    }
  }
  return {
    name: 'inktrace-pdfjs-assets',
    configResolved(c) {
      copy(c.publicDir)
    },
  }
}

export default defineConfig({
  plugins: [pdfjsAssets()],
  resolve: {
    // one copy of Yjs: document-core's instanceof checks and y-codemirror must see the same types
    dedupe: ['yjs', 'y-protocols', 'lib0', '@codemirror/state', '@codemirror/view'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:8787', ws: true },
    },
  },
  // pdf.js's worker (src/pdf-worker.ts) is a module
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 2500,
  },
})
