import { defineConfig } from 'vite'

export default defineConfig({
  resolve: {
    // SuperDoc refuses to open a room if two copies of Yjs are loaded
    dedupe: ['yjs', 'y-protocols', 'lib0'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:8787', ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 8000,
  },
})
