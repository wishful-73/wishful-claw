/*
 * Tauri 壳的一键启动：一条命令把「C# worker + 前端 dev server + Rust 壳」全拉起来。
 *
 * 与 electron-vite 的关系：**共用 5173 同一个前端服务**。
 *   - 5173 上已经有东西在服务 → 直接复用，不再起第二个 vite
 *     （比如 `npm run dev` 的 electron-vite 正开着，或者上一次 dev:tauri 的 vite 还在）
 *   - 5173 空着 → 用 shell-tauri/vite.renderer.config.mts 起一个
 * 目的只有一个：任何时刻只有一个前端服务，不会出现两份渲染层各自占内存。
 *
 * 用法：
 *   node scripts/dev-tauri.mjs              构建 worker 后启动
 *   node scripts/dev-tauri.mjs --no-build   跳过 dotnet build（worker 没改时省 20 秒）
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const SHELL_DIR = join(REPO, 'shell-tauri')
const PORT = Number(process.env.WISHFUL_CLAW_DEV_PORT ?? 5173)
const DEV_URL = `http://127.0.0.1:${PORT}`

/** dotnet 不在 PATH 里是常态，先用绝对路径。 */
const DOTNET = [
  'C:\\Program Files\\dotnet\\dotnet.exe',
  'C:\\Program Files (x86)\\dotnet\\dotnet.exe'
].find((p) => existsSync(p)) ?? 'dotnet'

const noBuild = process.argv.includes('--no-build')

let viteProc = null

function log(msg) {
  process.stdout.write(`[dev:tauri] ${msg}\n`)
}

async function isAlive(url) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    const res = await fetch(url, { signal: controller.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isAlive(url)) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`${label} 在 ${timeoutMs / 1000}s 内没起来：${url}`)
}

function killTree(pid) {
  // Windows 上 vite 会再派生子进程，只 kill 父进程会留孤儿
  spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
}

function shutdown(code) {
  if (viteProc && viteProc.pid) {
    log('关闭本次启动的前端服务')
    killTree(viteProc.pid)
    viteProc = null
  }
  process.exit(code ?? 0)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

async function main() {
  // ── 1. worker ──
  if (noBuild) {
    log('跳过 dotnet build（--no-build）')
  } else {
    log(`构建 C# worker：${DOTNET} build src/runtime/WishfulClaw.sln`)
    const build = spawnSync(
      DOTNET,
      ['build', join(REPO, 'src', 'runtime', 'WishfulClaw.sln'), '-v', 'quiet', '--nologo'],
      { cwd: REPO, stdio: 'inherit' }
    )
    if (build.status !== 0) {
      throw new Error(`worker 构建失败（exit ${build.status}）`)
    }
  }

  // ── 2. 前端服务：有就复用，没有才起 ──
  if (await isAlive(DEV_URL)) {
    log(`复用 ${DEV_URL} 上已有的前端服务`)
  } else {
    log(`启动前端服务 ${DEV_URL}`)
    viteProc = spawn(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['vite', '--config', join(SHELL_DIR, 'vite.renderer.config.mts')],
      {
        cwd: REPO,
        stdio: 'inherit',
        env: { ...process.env, WISHFUL_CLAW_DEV_PORT: String(PORT) },
        shell: process.platform === 'win32'
      }
    )
    viteProc.on('exit', (code) => {
      if (viteProc) {
        log(`前端服务退出（${code}），一并收尾`)
        viteProc = null
        shutdown(code ?? 1)
      }
    })
    await waitFor(DEV_URL, 90_000, '前端服务')
    log('前端服务就绪')
  }

  // ── 3. Rust 壳 ──
  // WISHFUL_CLAW_DEV_URL 让 main.rs 用这个地址，而不依赖 tauri.conf.json 的 devUrl
  log('启动 Tauri 壳（debug = dev 模式，数据目录 .wishful-claw-dev）')
  const shell = spawn('cargo', ['run'], {
    cwd: SHELL_DIR,
    stdio: 'inherit',
    env: { ...process.env, WISHFUL_CLAW_DEV_URL: DEV_URL },
    shell: process.platform === 'win32'
  })

  shell.on('exit', (code) => {
    log(`壳退出（${code}）`)
    shutdown(code ?? 0)
  })
}

main().catch((err) => {
  process.stderr.write(`[dev:tauri] ${err.message}\n`)
  shutdown(1)
})
