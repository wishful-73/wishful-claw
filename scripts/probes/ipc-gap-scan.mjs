/*
 * IPC 覆盖缺口静态比对（只读，不改任何文件）。
 *
 * 分母必须用 `MESSAGEPACK_INVOKE_CHANNELS`（权威 403 条），不是 channels.ts 的 338 ——
 * 后者漏了 76 个。这个坑记过一次，别再用错分母。
 *
 * 三件事：
 *   1. 权威清单里哪些 channel 在 Rust 壳侧**没有**处理
 *   2. 这些缺的里面，哪些在 TS 侧有**字面量调用方**（真实用到的）
 *   3. 有调用方的，把调用点列出来，方便判断值不值得补
 *
 * 「Rust 侧有没有处理」的判据：`src/tauri/src/**` 里出现过这个 channel 的字符串字面量，
 * 或命中前缀族（`fs:` / `plugin:` 这种由单个 handler 按前缀分流的）。
 * 判据是宽的 —— 宁可误判为「已覆盖」，也不要给人一份假的缺口清单。
 *
 * 用法: node scripts/probes/ipc-gap-scan.mjs [--json]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')

function walk(dir, exts, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, exts, out)
    else if (exts.some((e) => name.endsWith(e))) out.push(full)
  }
  return out
}

// ── 1. 权威分母 ────────────────────────────────────────────────────────────
const ROUTING = join(root, 'src/renderer/src/lib/ipc/messagepack-channel-routing.ts')
const routingSrc = readFileSync(ROUTING, 'utf8')
// 通道名的形状比想象中杂：除了 `ns:sub` 还有 `worker/ping`、`db/plugin-*`、`channel/*`
// 这些用 `/` 分段的。第一版正则只认 `:`，漏了 24 条，分母直接少一截。
const CHANNEL_RE = /^[a-z][a-z0-9-]*[:/][a-zA-Z0-9:/_.*-]+$/

// 只解析 `MESSAGEPACK_INVOKE_CHANNELS` 那个数组体（到第一个 `])` 为止），
// 文件后面还有两张同形状的表，混进来会虚增分母。
const bodyStart = routingSrc.indexOf('MESSAGEPACK_INVOKE_CHANNELS')
const bodyEnd = routingSrc.indexOf('])', bodyStart)
const body = routingSrc.slice(bodyStart, bodyEnd)
const authoritative = new Set()
for (const m of body.matchAll(/'([^']+)'/g)) {
  if (CHANNEL_RE.test(m[1])) authoritative.add(m[1])
}
// 数组里还有 `...Object.values(HOOK_IPC_CHANNELS)` 这种展开，字面量扫不到，得单独补。
const hookTypes = readFileSync(join(root, 'src/shared/hooks/types.ts'), 'utf8')
const hookStart = hookTypes.indexOf('HOOK_IPC_CHANNELS')
const hookBody = hookTypes.slice(hookStart, hookTypes.indexOf('}', hookStart))
for (const m of hookBody.matchAll(/'([^']+)'/g)) {
  if (CHANNEL_RE.test(m[1])) authoritative.add(m[1])
}

// ── 2. Rust 侧覆盖面 ───────────────────────────────────────────────────────
const rustFiles = walk(join(root, 'src/tauri/src'), ['.rs'])
const rustSrc = rustFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
const rustLiterals = new Set()
for (const m of rustSrc.matchAll(/"([^"\\\n]+)"/g)) {
  if (CHANNEL_RE.test(m[1])) rustLiterals.add(m[1])
}
// 前缀族：Rust 里常见的 `channel.starts_with("fs:")` / `strip_prefix("plugin:")` 形式
const rustPrefixes = new Set()
for (const m of rustSrc.matchAll(/(?:starts_with|strip_prefix)\(\s*"([a-z][a-zA-Z0-9-]*:)"/g)) {
  rustPrefixes.add(m[1])
}

function rustHandles(ch) {
  if (rustLiterals.has(ch)) return true
  for (const p of rustPrefixes) if (ch.startsWith(p)) return true
  return false
}

// ── 3. 调用方：**只看 renderer** ───────────────────────────────────────────
// `src/main` / `src/preload` 是 Electron 主进程与预加载层，Tauri 壳里根本不跑。
// 把它们算成调用方会把缺口虚报一大截（`plugin:feishu:*` 全是被 Electron 主进程
// 调的，壳这边根本没这条链路）。真正会穿过 IPC 桥的只有 renderer。
const tsFiles = walk(join(root, 'src/renderer/src'), ['.ts', '.tsx'])
const callers = new Map() // channel -> [relFile:line]
for (const file of tsFiles) {
  const rel = relative(root, file).replace(/\\/g, '/')
  // 跳过路由表自己：它罗列全部 channel，不算调用方
  if (rel.endsWith('messagepack-channel-routing.ts') || rel.endsWith('channels.ts')) continue
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/'([^']+)'/g)) {
      const ch = m[1]
      if (!authoritative.has(ch)) continue
      if (!callers.has(ch)) callers.set(ch, [])
      callers.get(ch).push(`${rel}:${i + 1}`)
    }
  })
}

// ── 4. 报告 ────────────────────────────────────────────────────────────────
const all = [...authoritative]
const covered = all.filter(rustHandles)
const missing = all.filter((c) => !rustHandles(c))
const missingLive = missing.filter((c) => callers.has(c))
const missingDead = missing.filter((c) => !callers.has(c))

const pct = ((covered.length / all.length) * 100).toFixed(1)
console.log(`权威分母 ${all.length}（messagepack-channel-routing.ts）`)
console.log(`壳侧已覆盖 ${covered.length}  (${pct}%)`)
console.log(`缺口 ${missing.length}  其中被真实调用 ${missingLive.length}、零调用方 ${missingDead.length}`)
console.log(`\nRust 字面量 ${rustLiterals.size} 条 / 前缀族 ${rustPrefixes.size} 个：${[...rustPrefixes].join(' ')}`)

console.log('\n=== 有真实调用方的缺口（按调用点数量降序）===')
const ranked = missingLive
  .map((c) => ({ channel: c, sites: callers.get(c) }))
  .sort((a, b) => b.sites.length - a.sites.length || a.channel.localeCompare(b.channel))
for (const { channel, sites } of ranked) {
  console.log(`\n${channel}   (${sites.length} 处)`)
  for (const s of sites.slice(0, 6)) console.log(`    ${s}`)
  if (sites.length > 6) console.log(`    … 另外 ${sites.length - 6} 处`)
}

console.log('\n=== 零调用方缺口（前缀归类）===')
const byPrefix = new Map()
for (const c of missingDead) {
  const p = c.split(':')[0] + ':*'
  byPrefix.set(p, (byPrefix.get(p) ?? 0) + 1)
}
for (const [p, n] of [...byPrefix].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${p.padEnd(20)} ${n}`)
}

// ── 5. 分母外的通道（2026-11-06 补的盲区） ─────────────────────────────────
// 上面那个 376 只覆盖 `MESSAGEPACK_INVOKE_CHANNELS`。但 `window.api.invoke(ch)`
// 走的是 `toMessagePackChannel()` —— 它对**任何** channel 都直接拼 `:msgpack`
// （`src/shared/messagepack/binary-ipc.ts:118`），不查任何表。
// 所以不在 376 里的通道同样会被渲染层调进来，而审计完全看不见它们。
//
// 实例：`app:get-login-item-settings` / `app:set-login-item-settings`
// （`RuntimePanel.tsx:33,48`）—— 设置里的「开机自启」开关，一直没在分母里。
const outOfList = new Map()
for (const file of tsFiles) {
  const rel = relative(root, file).replace(/\\/g, '/')
  if (rel.endsWith('messagepack-channel-routing.ts') || rel.endsWith('channels.ts')) continue
  const src = readFileSync(file, 'utf8')
  const lines = src.split(/\r?\n/)
  // `invoke('x')` / `invoke<T>('x')` / `invoke(\n  'x'` 都算
  for (const m of src.matchAll(/\.invoke\s*(?:<[^>()]*>)?\s*\(\s*'([^']+)'/g)) {
    const ch = m[1]
    if (!CHANNEL_RE.test(ch)) continue
    if (authoritative.has(ch)) continue
    const line = src.slice(0, m.index).split(/\r?\n/).length
    const key = ch
    if (!outOfList.has(key)) outOfList.set(key, [])
    const site = `${rel}:${line}`
    if (!outOfList.get(key).includes(site)) outOfList.get(key).push(site)
  }
}

const outUnhandled = [...outOfList].filter(([ch]) => !rustHandles(ch))
console.log(
  `\n=== 分母外的 invoke 通道 ${outOfList.size} 条，其中壳侧未处理 ${outUnhandled.length} 条 ===`
)
for (const [ch, sites] of outUnhandled.sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${ch}  (${sites.length} 处)  ${sites.slice(0, 3).join('  ')}`)
}
