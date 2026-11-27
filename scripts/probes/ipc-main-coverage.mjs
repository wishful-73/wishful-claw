/*
 * 壳侧 IPC 缺口的「该不该补」判据（只读）。
 *
 * ## 为什么要这个
 *
 * `ipc-gap-scan.mjs` 只回答「Rust 壳少了哪些 channel」。少了不等于该补 ——
 * 门里有一批**主仓 Electron 自己也没实现**的通道（`process:list` 就是：
 * `channels.ts` 里有常量、`background-process-slice.ts` 里有调用，
 * 但主仓的 `src/main` 里连一个 handler 都没有）。把它们算进「缺口」等于凭空造工作量。
 *
 * 所以真正的判据是三层：
 *
 * | 层 | 判据 | 结论 |
 * |---|---|---|
 * | 有调用方 + 主仓有实现 | `src/main/**` 出现该 channel 字面量 | **真缺口，该搬** |
 * | 有调用方 + 主仓没实现 | 两边都没有 | 死 channel，别管 |
 * | 无调用方 | — | 不排期 |
 *
 * 换句话：**Rust 壳的「跑通」标准是搬完主仓 Electron 主进程的能力，不是把 365 条填满。**
 *
 * ## 用法
 *
 * ```
 * node scripts/probes/ipc-main-coverage.mjs           # 人读
 * node scripts/probes/ipc-main-coverage.mjs --json    # 机读
 * ```
 *
 * 依赖 `ipc-gap-scan.mjs --json`。那份 JSON 是唯一真相来源 ——
 * 别在本文件里重写一遍扫描逻辑，两份判据必然会漂移。
 *
 * ## 为什么读的是**主仓**路径（T-228 修复，2026-11-10）
 *
 * 判据的第二列是「主仓 Electron 主进程有没有实现这个 channel」。
 * 原实现读的是 `join(root, 'src/main')` —— 相对**本仓**。但本仓按用户要求
 * 「全面去除跟 Electron 相关的东西」已经把 `src/main` 整个删了，
 * 于是 `walk()` 直接 ENOENT 崩掉，脚本**完全不可用**。
 *
 * 现在改成读主仓（默认 `D:\claw\wishful-claw`，可用 `WISHFUL_MAIN_REPO` 覆盖），
 * 并且主仓缺失时**明确报错退出**而不是崩栈 —— 一个安静的「0 条待搬」是最坏的结果。
 *
 * ## ⚠️ 本文件的判据对主仓**只能看到一半**，别拿它当对账依据（T-236）
 *
 * 这里只认「字符串字面量」。而主仓用表式注册：
 *
 * ```ts
 * registerMessagePackHandler(IPC.SKILLS_READ, handler)   // ← 常量，本文件匹配不到
 * ```
 *
 * 实测：主仓 `src/main` 里 `ipcMain.handle/on` 的**直接**调用只有 6 处，
 * 而 `registerMessagePackHandler` 有 30 个文件在调 —— 99% 的注册走这个 helper。
 * 所以本文件对主仓会**大面积漏扫**，得出的「该搬 0 条」是假阴性。
 *
 * **要回答「主仓注册了、本仓缺什么」，用 `main-repo-parity.mjs`**（T-236）：
 * 它会反查主仓 `channels.ts` 的常量表，两种形态都收。
 * 本文件保留的用途只有「按字面量粗看主仓哪些域在动」。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const JSON_MODE = process.argv.includes('--json')
const log = JSON_MODE ? () => {} : (...args) => console.log(...args)

/**
 * 主仓位置。判据要问的是「主仓有没有实现」，不是本仓 —— 本仓的 `src/main`
 * 已经按「全面去除 Electron」删掉了。
 */
const MAIN_REPO = process.env.WISHFUL_MAIN_REPO || 'D:\\claw\\wishful-claw'
const MAIN_SRC = join(MAIN_REPO, 'src', 'main')

if (!existsSync(MAIN_SRC)) {
  console.error(
    `找不到主仓的 Electron 主进程目录：${MAIN_SRC}\n` +
      '本探针的判据是「主仓有没有实现这个 channel」，没有主仓就无法判断。\n' +
      '设 WISHFUL_MAIN_REPO 指向主仓根目录后重跑。\n\n' +
      '注意：不要让它退化成「0 条待搬」—— 那是看起来最好的错误答案。'
  )
  process.exit(2)
}

function walk(dir, exts, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, exts, out)
    else if (exts.some((e) => name.endsWith(e))) out.push(full)
  }
  return out
}

// ── 1. 拿缺口清单（唯一真相来源）─────────────────────────────────────────────
const raw = execFileSync(process.execPath, [join(here, 'ipc-gap-scan.mjs'), '--json'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024
})
const scan = JSON.parse(raw)

// ── 2. 主仓 Electron 主进程的实现面 ─────────────────────────────────────────
//
// 判据是「主仓 `src/main/**` 里出现过这个 channel 的字符串字面量」。
// 宽松一点没关系：主进程里只在注释提到某个 channel 也算命中 ——
// 宁可把「死 channel」误判成「待搬」，也不要给人一份漏了真活儿的清单。
const mainFiles = walk(MAIN_SRC, ['.ts']).map((full) => ({
  rel: relative(MAIN_REPO, full).replace(/\\/g, '/'),
  source: readFileSync(full, 'utf8')
}))
log(`主仓：${MAIN_REPO}（src/main ${mainFiles.length} 个 .ts）`)

/** channel -> [主仓文件:行号] */
function mainSites(channel) {
  const sites = []
  // 精确到引号，避免 `ssh:fs:read-file` 命中 `ssh:fs:read-file-binary` 的前缀
  const needle = new RegExp(`['"\`]${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`)
  for (const { rel, source } of mainFiles) {
    const m = source.match(needle)
    if (!m) continue
    sites.push(`${rel}:${source.slice(0, m.index).split(/\r?\n/).length}`)
  }
  return sites
}

// ── 3. 分类 ────────────────────────────────────────────────────────────────
const rows = scan.live.map(({ channel, sites }) => {
  const main = mainSites(channel)
  return { channel, callers: sites, main, port: main.length > 0 }
})

const toPort = rows.filter((r) => r.port)
const deadInMain = rows.filter((r) => !r.port)

// 按域归组，方便判断「一次搬一个模块」
const byDomain = new Map()
for (const r of toPort) {
  const domain = r.channel.split(/[:/]/)[0]
  if (!byDomain.has(domain)) byDomain.set(domain, [])
  byDomain.get(domain).push(r)
}

log(`壳侧缺口 ${scan.missing} 条，其中被真实调用 ${scan.live.length} 条。`)
log(
  `  · 主仓有实现、该搬      ${toPort.length} 条  ← 真正的待办\n` +
    `  · 主仓也没有（死 channel）${deadInMain.length} 条  ← 不用管`
)
log(`\n=== 该搬的，按域归组 ===`)
for (const [domain, list] of [...byDomain].sort((a, b) => b[1].length - a[1].length)) {
  log(`\n${domain}:*  ${list.length} 条`)
  for (const r of list.sort((a, b) => b.callers.length - a.callers.length)) {
    log(`  ${r.channel.padEnd(34)} 调用 ${String(r.callers.length).padStart(2)} 处   主仓 ${r.main[0]}`)
  }
}

if (deadInMain.length) {
  log(`\n=== 主仓也没有实现（照搬不了，别排期）===`)
  for (const r of deadInMain.sort((a, b) => b.callers.length - a.callers.length)) {
    log(`  ${r.channel.padEnd(34)} 调用 ${String(r.callers.length).padStart(2)} 处   ${r.callers[0]}`)
  }
}

if (JSON_MODE) {
  console.log(
    JSON.stringify(
      {
        gapTotal: scan.missing,
        liveTotal: scan.live.length,
        toPort: rows.filter((r) => r.port),
        deadInMain: rows.filter((r) => !r.port),
        byDomain: Object.fromEntries([...byDomain].map(([k, v]) => [k, v.map((r) => r.channel)]))
      },
      null,
      2
    )
  )
}
