/*
 * 生成 Tauri 壳用的前端资产：src/tauri/dist-renderer。
 *
 * 为什么需要这个脚本
 * ------------------
 * `tauri.conf.json` 的 `frontendDist` 指向 `dist-renderer`，但**没有任何东西负责生成它**。
 * 官方 `tauri build` 被跳过（本仓直接调 `cargo build`），于是就靠人手工敲
 * `npx vite build --config src/tauri/vite.renderer.config.mts`，还要记得**别带 --sourcemap**。
 * T-027 就是这么踩的：诊断时带了 sourcemap，产物 67.8 MB（其中 51.4 MB 是 .map），
 * Tauri 把整个目录 Brotli 压进 exe ⇒ exe 19.40 MB 里约 10 MB 是 sourcemap。
 *
 * 本脚本做的事
 * ------------
 * 1. 清掉旧产物（避免上一轮的残留 map 混进去）
 * 2. 调 vite build，**默认不带 sourcemap**
 * 3. 产物自检：有 `.map` 就报错退出（把「记漏」变成「构建失败」）
 * 4. 首屏静态闭包自检：设置页 chunk 不许回到启动路径（T-026）
 *
 * 用法
 * ----
 *   node scripts/build-frontend-tauri.mjs            生产构建（无 sourcemap）
 *   node scripts/build-frontend-tauri.mjs --sourcemap 诊断用（会警告产物含 map）
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const SHELL_DIR = join(REPO, 'src', 'tauri')
const OUT_DIR = join(SHELL_DIR, 'dist-renderer')
const CONFIG = join(SHELL_DIR, 'vite.renderer.config.mts')

const wantSourcemap =
  process.argv.includes('--sourcemap') || process.env.WISHFUL_CLAW_FRONTEND_SOURCEMAP === '1'

function log(msg) {
  process.stdout.write(`[frontend:tauri] ${msg}\n`)
}

function dirStats(dir) {
  let files = 0
  let bytes = 0
  let maps = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    for (const name of readdirSync(cur)) {
      const full = join(cur, name)
      const st = statSync(full)
      if (st.isDirectory()) {
        stack.push(full)
      } else {
        files += 1
        bytes += st.size
        if (name.endsWith('.map')) maps += 1
      }
    }
  }
  return { files, bytes, maps }
}

// ── 1. 清旧产物 ──
// vite 自己会 emptyOutDir，但目录不存在 / 上次被中断时留着残骸更麻烦，先自己来一遍。
if (existsSync(OUT_DIR)) {
  log(`清理旧产物 ${OUT_DIR}`)
  rmSync(OUT_DIR, { recursive: true, force: true })
}

// ── 2. 构建 ──
const args = ['vite', 'build', '--config', CONFIG]
if (wantSourcemap) args.push('--sourcemap')

log(`构建前端：npx ${args.join(' ')}`)
const build = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, {
  cwd: REPO,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})

if (build.status !== 0) {
  process.stderr.write(`[frontend:tauri] 构建失败（exit ${build.status}）\n`)
  process.exit(build.status ?? 1)
}

// ── 3. 自检 ──
if (!existsSync(OUT_DIR)) {
  process.stderr.write(`[frontend:tauri] 构建"成功"但产物目录不存在：${OUT_DIR}\n`)
  process.exit(1)
}

const { files, bytes, maps } = dirStats(OUT_DIR)
log(`产物 ${files} 个文件，${(bytes / 1048576).toFixed(2)} MB，${maps} 个 .map`)

if (maps > 0 && !wantSourcemap) {
  // 不该发生：没请求 sourcemap 却出了 map。宁可失败也不要静默嵌进 exe。
  process.stderr.write(
    `[frontend:tauri] 意外产物：${maps} 个 .map 文件。它们会被整段压进 exe（T-027）。\n`
  )
  process.exit(1)
}

if (wantSourcemap) {
  log('注意：本次产物含 sourcemap，仅用于诊断；发布前请不带 --sourcemap 重新构建')
} else {
  log('干净产物就绪：src/tauri/dist-renderer')
}

// ── 4. 首屏静态闭包自检（T-026）──
//
// 为什么盯结构而不是字节数：入口 chunk 的体积会因为无关改动上下浮动，卡一个 MB 数字
// 两天就得调一次；而「设置页不该在启动路径上」是一条**语义**判据，今天成立、以后也成立。
// 首屏要下载/解析什么 = 从入口沿**静态** import 走到的全部 chunk；动态 import 的不算。
const assetDir = join(OUT_DIR, 'assets')
if (existsSync(assetDir)) {
  const jsFiles = readdirSync(assetDir).filter((f) => f.endsWith('.js'))
  const entry = jsFiles
    .filter((f) => /^index-.*\.js$/.test(f))
    .sort((a, b) => statSync(join(assetDir, b)).size - statSync(join(assetDir, a)).size)[0]

  if (entry) {
    const STATIC_RE = /(?:from\s*|import\s+)["']\.\/([\w.@-]+\.js)["']/g
    const reached = new Set()
    const queue = [entry]
    while (queue.length) {
      const name = queue.pop()
      if (reached.has(name)) continue
      reached.add(name)
      const code = readFileSync(join(assetDir, name), 'utf8')
      let m
      STATIC_RE.lastIndex = 0
      while ((m = STATIC_RE.exec(code))) {
        // `import("./x.js")` 是动态的，不在首屏
        if (code.slice(m.index, m.index + 7) === 'import(') continue
        if (!reached.has(m[1]) && jsFiles.includes(m[1])) queue.push(m[1])
      }
    }

    const violation = [...reached].filter((f) => /^SettingsPage-/.test(f))
    // 两条判据同时成立才算过：
    //   ① 启动路径里**不许**有 SettingsPage chunk
    //   ② 这个 chunk **必须存在**
    // 只查 ① 会被「改回静态 import」骗过去 —— 那时 Rollup 把模块折进入口 chunk，
    // 根本不会生成 SettingsPage-*.js，① 就永远不成立。② 才是这条守卫的牙齿。
    const chunkExists = jsFiles.some((f) => /^SettingsPage-/.test(f))
    if (violation.length > 0 || !chunkExists) {
      process.stderr.write(
        `[frontend:tauri] 首屏静态闭包自检失败：${
          violation.length > 0
            ? `${violation.join(', ')} 又在启动路径上`
            : '找不到 SettingsPage 独立 chunk（多半被改回静态 import 并折进入口 chunk 了）'
        }。\n` +
          `  设置页与主界面互斥渲染，首屏不该下载它（T-026）。\n` +
          `  检查是否有人把 settings-page-lazy 改回静态 import。\n`
      )
      process.exit(1)
    }

    let closureBytes = 0
    for (const f of reached) closureBytes += statSync(join(assetDir, f)).size
    log(
      `首屏静态闭包 ${(closureBytes / 1048576).toFixed(3)} MB / ${reached.size} 个 chunk（设置页已按需加载）`
    )
  }
}
