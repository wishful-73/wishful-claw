/*
 * 主仓对账量具：主仓**真正注册**了哪些 IPC channel，本仓缺哪些。
 *
 * ## 为什么需要它（T-228 续修，2026-11-10）
 *
 * `ipc-gap-scan.mjs` 回答「本仓壳侧少了哪些 channel」，但它**没有能力回答
 * 「少了的是不是主仓有」** —— 它那维「主仓侧有痕迹」实际扫的是本仓
 * `src/host` / `src/runtime`（T-170 改的，注释也写明了），不是主仓。
 * 名字误导，容易让人以为已经对过主仓。
 *
 * 而 `ipc-main-coverage.mjs` 的字面量判据**对主仓无效**：主仓用
 * `registerMessagePackHandler<Args, Result>(IPC.SOME_CONST, handler)` 表式注册，
 * 大量 channel 只以常量名出现，字面量扫描一个都匹配不到。
 * （实测：字面量判据说「该搬 0 条」，常量反查后是 9 条 —— 假阴性。）
 *
 * 本量具同时收两种形态：
 *
 * | 形态 | 例子 |
 * |---|---|
 * | 直接字面量 | `registerMessagePackHandler('fs:read-file', …)` |
 * | 常量引用 | `registerMessagePackHandler(IPC.FS_READ_FILE, …)` → 反查主仓 `channels.ts` |
 *
 * ## 用法
 *
 * ```
 * node scripts/probes/main-repo-parity.mjs             # 人读
 * node scripts/probes/main-repo-parity.mjs --json      # 机读
 * set WISHFUL_MAIN_REPO=D:\other\path                  # 主仓不在默认位置时
 * ```
 *
 * 主仓默认 `D:\claw\wishful-claw`。找不到时**明确报错退出**，
 * 不退化成「0 条待搬」—— 那是最坏的答案。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const MAIN = process.env.WISHFUL_MAIN_REPO || 'D:\\claw\\wishful-claw'
const JSON_MODE = process.argv.includes('--json')
const log = JSON_MODE ? () => {} : (...a) => console.log(...a)

const MAIN_IPC = join(MAIN, 'src', 'main')
if (!existsSync(MAIN_IPC)) {
  console.error(
    `找不到主仓 Electron 主进程目录：${MAIN_IPC}\n` +
      '本量具的判据是「主仓有没有注册这个 channel」，没有主仓就无法判断。\n' +
      '设 WISHFUL_MAIN_REPO 指向主仓根目录后重跑。'
  )
  process.exit(2)
}

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, exts, out)
    else if (exts.some((e) => name.endsWith(e))) out.push(full)
  }
  return out
}

// ── 1. 主仓 channels.ts 的常量表 ──────────────────────────────────────────
const constMap = new Map()
const channelFiles = walk(join(MAIN, 'src'), ['.ts']).filter((f) => /channels?\.ts$/.test(f))
for (const f of channelFiles) {
  const src = readFileSync(f, 'utf8')
  for (const m of src.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*:\s*['"]([^'"]+)['"]/gm)) {
    constMap.set(m[1], m[2])
  }
}
log(`主仓 channels.ts ${channelFiles.length} 个，常量 ${constMap.size} 条`)

// ── 2. 主仓注册的 channel ────────────────────────────────────────────────
//
// 泛型参数 `<{path: string}, string>` 里含逗号和冒号，`\s*\(` 会卡在 `<`。
// 用 `<[^()]*?>` 吃掉一对尖括号即可 —— 参数类型里不会出现嵌套函数签名。
const registered = new Map()
const REG_RE =
  /(?:registerMessagePackHandler|ipcMain\.(?:handle|on))\s*(?:<[^()]*?>)?\s*\(\s*(?:IPC\.)?(['"]?)([A-Za-z_][A-Za-z0-9_]*|['"][^'"]+['"])\1/g

for (const f of walk(MAIN_IPC, ['.ts'])) {
  const src = readFileSync(f, 'utf8')
  const rel = f.replace(MAIN, '').replace(/^[\\/]/, '').replace(/\\/g, '/')
  for (const m of src.matchAll(REG_RE)) {
    const raw = m[2].trim()
    let channel
    if (raw.startsWith("'") || raw.startsWith('"')) channel = raw.slice(1, -1)
    else if (/^[A-Z][A-Z0-9_]+$/.test(raw)) channel = constMap.get(raw)
    else channel = raw
    if (!channel || !/^[a-z][a-z0-9-]*[:/]/.test(channel)) continue
    const line = src.slice(0, m.index).split(/\r?\n/).length
    if (!registered.has(channel)) registered.set(channel, [])
    registered.get(channel).push(`${rel}:${line}`)
  }
}
log(`主仓 ${MAIN} 注册 channel ${registered.size} 条`)

// ── 3. 本仓缺口清单（唯一真相来源：ipc-gap-scan）────────────────────────
const scan = JSON.parse(
  execFileSync(process.execPath, [join(here, 'ipc-gap-scan.mjs'), '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  }).replace(/^\uFEFF/, '')
)
const liveRows = (scan.live || []).map((r) => ({
  ch: typeof r === 'string' ? r : r.channel,
  sites: (typeof r === 'string' ? [] : r.sites) || []
}))
const deadRows = (scan.dead || []).map((r) => ({
  ch: typeof r === 'string' ? r : r.channel,
  sites: []
}))
const callers = new Map(liveRows.map((r) => [r.ch, r.sites]))
const gaps = [...liveRows, ...deadRows]

log(`本仓缺口 ${scan.missing} 条（有调用方 ${liveRows.length} / 零调用方 ${deadRows.length}）`)

// ── 4. 对账 ──────────────────────────────────────────────────────────────
const port = [] // 主仓有 → 该搬
const unreachable = [] // 主仓也没有 → 照搬不了
for (const { ch } of gaps) {
  if (registered.has(ch)) port.push({ channel: ch, main: registered.get(ch), callers: callers.get(ch) || [] })
  else unreachable.push({ channel: ch, callers: callers.get(ch) || [] })
}

// 三档分离（T-228 §五 第 4 条）：不许把「该搬」「照搬不了」「有调用方」混成一个数字
const live = (r) => r.callers.length > 0

log(`\n=== 主仓真注册了 → 该搬 ${port.length} 条（其中有调用方 ${port.filter(live).length}）===`)
for (const r of port.sort((a, b) => b.callers.length - a.callers.length || a.channel.localeCompare(b.channel))) {
  log(`  ${r.channel.padEnd(38)} 调用 ${String(r.callers.length).padStart(2)} 处   主仓 ${r.main[0]}`)
  for (const s of r.callers.slice(0, 2)) log(`      调用点 ${s}`)
}

log(`\n=== 主仓也没注册 → 照搬不了 ${unreachable.length} 条（其中有调用方 ${unreachable.filter(live).length}）===`)
for (const r of unreachable.sort((a, b) => b.callers.length - a.callers.length || a.channel.localeCompare(b.channel))) {
  log(`  ${r.channel.padEnd(38)} 调用 ${String(r.callers.length).padStart(2)} 处`)
}

// ── 5. 反向：主仓注册了但本仓不算缺口 ────────────────────────────────────
const gapSet = new Set(gaps.map((g) => g.ch))
const mainOnly = [...registered.keys()].filter((c) => !gapSet.has(c))
log(`\n=== 主仓注册了、本仓不算缺口 ${mainOnly.length} 条（本仓已覆盖，或本仓没声明）===`)

if (JSON_MODE) {
  console.log(
    JSON.stringify(
      {
        mainRepo: MAIN,
        mainRegistered: registered.size,
        gapTotal: scan.missing,
        toPort: port,
        unreachable,
        mainOnly
      },
      null,
      2
    )
  )
}
