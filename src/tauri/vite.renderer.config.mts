import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// 主仓根。渲染层一行不改，直接复用 src/renderer 的四个入口。
// 本目录是 src/tauri，往上两级才是仓库根。
const HERE = import.meta.dirname
const REPO = resolve(HERE, '../..')

/**
 * 给 Tauri 壳用的渲染层配置。
 *
 * 与 electron.vite.config.ts 的 renderer 段保持一致（alias / 插件 / 入口），
 * 只有一处不同：产物出到 src/tauri/dist-renderer，不覆盖 electron 的 out/。
 *
 * 端口 5273（T-057，2026-11-05）：曾经与 electron-vite 共用 5173，但「复用已有
 * 服务」分不清对面是本仓还是主仓/正式版的前端——端口分开后只可能复用本仓自己的。
 *
 * 注意本文件必须是 .mts：纯 vite 加载 .ts 配置会用 esbuild 打成 CJS，
 * 而 @tailwindcss/vite 是 ESM-only，会直接报错。
 */
export default defineConfig({
  root: resolve(REPO, 'src/renderer'),
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WISHFUL_CLAW_DEV_PORT ?? 5273),
    strictPort: true
  },
  resolve: {
    alias: {
      '@renderer': resolve(REPO, 'src/renderer/src'),
      '@shared': resolve(REPO, 'src/shared')
    }
  },
  plugins: [react(), tailwindcss()],
  build: {
    outDir: resolve(HERE, 'dist-renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(REPO, 'src/renderer/index.html'),
        launcher: resolve(REPO, 'src/renderer/launcher.html'),
        clipboard: resolve(REPO, 'src/renderer/clipboard.html'),
        'file-search': resolve(REPO, 'src/renderer/file-search.html')
      }
    }
  }
})
