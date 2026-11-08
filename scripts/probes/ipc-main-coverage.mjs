/*
 * 壳侧 IPC 缺口的「该不该补」判据（只读）。
 *
 * ## 为什么要这个
 *
 * `ipc-gap-scan.mjs` 只回答「Rust 壳少了哪些 channel」。少了不等于该补 ——
 * 门里有一批**主仓 Electron 自己也没实现**的通道（`process:list` 就是：
 * `channels.ts` 里有常量、`background-process-slice.ts` 里有调用，
 * 但 `src/main` 里连一个 handler 都没有）。把它们算进「缺口」等于凭空造工作量。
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
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const JSON_MODE = process.argv.includes('--json')
const log = JSON_MODE ? () => {} : (...args) => console.log(...args)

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
// 判据是「`src/main/**` 里出现过这个 channel 的字符串字面量」。
// 宽松一点没关系：主进程里只在注释提到某个 channel 也算命中 ——
// 宁可把「死 channel」误判成「待搬」，也不要给人一份漏了真活儿的清单。
const mainFiles = walk(join(root, 'src/main'), ['.ts']).map((full) => ({
  rel: relative(root, full).replace(/\\/g, '/'),
  source: readFileSync(full, 'utf8')
}))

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
