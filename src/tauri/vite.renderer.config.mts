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
 * 端口固定 5173 —— 与 electron-vite 的 renderer 同端口。两套壳共用**同一个**前端
 * 开发服务：谁先起谁占着，另一个直接连，所以永远只有一个 vite 在跑。
 *
 * 注意本文件必须是 .mts：纯 vite 加载 .ts 配置会用 esbuild 打成 CJS，
 * 而 @tailwindcss/vite 是 ESM-only，会直接报错。
 */
export default defineConfig({
  root: resolve(REPO, 'src/renderer'),
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WISHFUL_CLAW_DEV_PORT ?? 5173),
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
