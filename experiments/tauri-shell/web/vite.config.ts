import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5211, strictPort: true },
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        browser: resolve(__dirname, 'browser.html'),
        corner: resolve(__dirname, 'corner.html'),
        blurtest: resolve(__dirname, 'blurtest.html')
      }
    }
  }
})
