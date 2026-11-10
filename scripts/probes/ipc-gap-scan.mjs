/*
 * IPC 覆盖缺口静态比对（只读，不改任何文件）。
 *
 * 分母必须用 `MESSAGEPACK_INVOKE_CHANNELS`（权威 365 条 = 357 字面量 + 8 条 HOOK 展开），
 * 不是 channels.ts 的 338 —— 后者漏了一批。这个坑记过一次，别再用错分母。
 *
 * 三件事：
 *   1. 权威清单里哪些 channel 在 Rust 壳侧**没有**处理
 *   2. 这些缺的里面，哪些在 TS 侧有**真实调用方**（真实用到的）
 *   3. 有调用方的，把调用点列出来，方便判断值不值得补
 *
 * 「Rust 侧有没有处理」的判据：`src/tauri/src/**` 里出现过这个 channel 的字符串字面量，
 * 或命中前缀族（`fs:` / `plugin:` 这种由单个 handler 按前缀分流的）。
 * 判据是宽的 —— 宁可误判为「已覆盖」，也不要给人一份假的缺口清单。
 *
 * ## 2026-11-07 修两个让结论失效的缺陷（T-068）
 *
 * ① **数组边界用括号配平，不是 `indexOf('])')`**。旧写法从锚点往后找第一个 `])`，
 *    结果 `MESSAGEPACK_INVOKE_CHANNELS` 注释里出现的 `])` 就把数组提前切断 ——
 *    357 条只扫到 357 条纯属巧合，一旦有人在数组中间加带 `])` 的注释就会静默少收。
 *    现在配平方括号，并且能跳过字符串与注释。
 *
 * ② **调用方扫描必须认三种写法**。旧版只认行内单引号字面量，于是：
 *    - `wrapped.invoke(IPC.FILE_SEARCH_QUERY, ...)` 这种常量间接引用全漏；
 *    - 跨行的 `invoke(\n  'x',` 全漏。
 *    实测后果：`file-search:*` 明明有 5 处真实调用，被报成「零调用方」。
 *    常量映射从 `src/renderer/src/lib/ipc/channels.ts` 与 `constants` 族反查。
 *
 * 用法: node scripts/probes/ipc-gap-scan.mjs [--json] [--verbose]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')

/**
 * `--json` 时把报告静默，末尾只吐一份结构化结果。
 *
 * 用法注释里早就写了 `[--json]`，但一直没实现 —— 下游工具（`ipc-main-coverage.mjs`）
 * 于是没法消费本脚本的结论，只能复制一遍扫描逻辑，两份判据必然漂移。
 * 不加参数时行为与以前**逐字一致**。
 */
const JSON_MODE = process.argv.includes('--json')
const log = JSON_MODE ? () => {} : (...args) => console.log(...args)

function walk(dir, exts, out = []) {
  // T-170：目录可能整个不存在（`src/main` 已随 Electron 退场删除）。量具是**诊断工具**，
  // 遇到缺目录应当降级为「这一维扫不到」，而不是整份报告崩掉 —— 崩掉会让上游守卫
  // 报成「量具坏了」，把「本仓没有这一层」误诊成「代码有问题」。
  if (!existsSync(dir)) return out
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

/**
 * 取 `anchor` 之后第一个 `[...]` 的**配对内容**（跳过字符串与注释）。
 *
 * 别退回 `indexOf('])')` —— 数组中间的注释里只要出现 `])` 就会提前截断，
 * 而且不报错，只是分母静默变小（T-068 实测踩过）。
 */
function extractArrayBody(source, anchor) {
  const at = source.indexOf(anchor)
  if (at < 0) throw new Error(`找不到 ${anchor}`)
  const open = source.indexOf('[', at)
  if (open < 0) throw new Error(`${anchor} 后没有 [`)
  let depth = 0
  let quote = null
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    if (quote) {
      if (c === '\\') {
        i++
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++
      i++
      continue
    }
    if (c === '[') depth++
    else if (c === ']' && --depth === 0) return source.slice(open + 1, i)
  }
  throw new Error(`${anchor} 的方括号没配平`)
}

const body = extractArrayBody(routingSrc, 'MESSAGEPACK_INVOKE_CHANNELS')
const authoritative = new Set()
for (const m of body.matchAll(/'([^']+)'/g)) {
  if (CHANNEL_RE.test(m[1])) authoritative.add(m[1])
}
// 数组里还有 `...Object.values(HOOK_IPC_CHANNELS)` 这种展开，字面量扫不到，得单独补。
// 只取 `HOOK_IPC_CHANNELS` 这个对象体（它的 `} as const` 是第一个右花括号，内部无嵌套）。
// 别整文件扫 —— `HOOK_REVERSE_METHODS` 里的 `hooks/run` 也是通道形状，会虚增一条。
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
//
// ## 为什么不用「扫所有单引号字面量」（T-068 踩了三次）
//
// 第一版按行扫 `'([^']+)'`，结果 **`clipboard:hide` 明明在文件里却匹配不到** ——
// 因为 JSX 里的英文撇号 / 注释里的单引号会让正则在整文件范围内错位，
// 一次错位就把后面所有字面量的配对全带偏。实测 `clipboard/main.tsx` 66 个字面量
// 只识别出 2 个，于是「有真实调用方的缺口」被打成 0。
//
// ## 为什么还要解析常量表（T-068 第三次踩）
//
// 上面那版「扫引号字面量」看起来齐了，实际还是漏 —— 渲染层大量写成
// `ipcClient.invoke(IPC.FS_READ_FILE_BINARY, ...)`，通道名只出现在
// `channels.ts` 的常量表里，而那个文件被跳过了。于是所有走常量的通道
// 全被算成「零调用方」。
//
// 现在把 `channels.ts` 解析成 `CONST -> 'channel'` 映射，再扫 `IPC.CONST`
// 的引用点。同名字符串在两处都算调用方。
const tsFiles = walk(join(root, 'src/renderer/src'), ['.ts', '.tsx'])
const rendererFiles = []
for (const file of tsFiles) {
  const rel = relative(root, file).replace(/\\/g, '/')
  // 跳过路由表自己：它罗列全部 channel，不算调用方
  if (rel.endsWith('messagepack-channel-routing.ts') || rel.endsWith('channels.ts')) continue
  rendererFiles.push({ rel, source: readFileSync(file, 'utf8') })
}

const callers = new Map() // channel -> [relFile:line]
function noteCaller(ch, rel, line) {
  if (!callers.has(ch)) callers.set(ch, [])
  const site = `${rel}:${line}`
  if (!callers.get(ch).includes(site)) callers.get(ch).push(site)
}

// ① 直接写字面量：`invoke('cron:list')`
for (const { rel, source } of rendererFiles) {
  for (const m of source.matchAll(/['"]([a-z][a-z0-9-]*[:/][a-zA-Z0-9:/_.*-]+)['"]/g)) {
    const ch = m[1]
    if (!CHANNEL_RE.test(ch)) continue
    noteCaller(ch, rel, source.slice(0, m.index).split(/\r?\n/).length)
  }
}

const channelsSrc = readFileSync(join(root, 'src/renderer/src/lib/ipc/channels.ts'), 'utf8')
const constToChannel = new Map()
for (const m of channelsSrc.matchAll(/([A-Z][A-Z0-9_]+)\s*:\s*'([^']+)'/g)) {
  if (CHANNEL_RE.test(m[2])) constToChannel.set(m[1], m[2])
}

// ② 走常量：`invoke(IPC.FS_READ_FILE_BINARY)`
for (const { rel, source } of rendererFiles) {
  for (const m of source.matchAll(/\b[A-Z][A-Z0-9_]*\.([A-Z][A-Z0-9_]+)\b/g)) {
    const ch = constToChannel.get(m[1])
    if (!ch) continue
    noteCaller(ch, rel, source.slice(0, m.index).split(/\r?\n/).length)
  }
}

// ── 3.5 宿主侧痕迹 ──────────────────────────────────────────────────────────
//
// 「渲染层有调用方」只证明**界面上点得到**，不证明壳侧真能跑。
//
// 反例已经踩到：`process:list` / `process:kill` / `process:write` 的三个调用点
// 实实在在位于 `background-process-slice.ts`，但宿主侧**一条实现都没有** ——
// 全仓只出现在 `channels.ts` 常量表和路由表里。照这类缺口去补实现，等于给一个
// 谁也不知道该管什么的通道发明语义。
//
// 判据刻意保守，只说「宿主侧有痕迹」，不说「宿主有实现」：
//
//   1. `src/host/**/*.ts` 出现该 channel 的字面量（渠道运行时 + 其 IPC handler）
//   2. `src/runtime/**/*.cs` 出现 `ns/sub` 形态（worker 的 method 名）
//
// T-170：这一维原来扫 `src/main`（Electron 主进程）。本仓已删除该目录，宿主实现在
// Rust 壳（由 `rustHandles()` 判覆盖）与 `src/host` 的渠道运行时之间，所以改扫后者。
//
// 为什么不再加「常量引用」一条：宿主侧也用局部常量注册
// （`ipcMain.handle(ASSET_STATUS, …)`），而那些常量**不在** renderer 的
// `channels.ts` 里，无从反查。硬凑会引入一堆假阳性 —— 宁可把结论标成「未见痕迹」。
//
// 反过来，`:` → `/` 也不能无条件换形：`plugin:exec` 对应 worker 的
// `plugin/exec`，但 `mcp:list` 在 worker 里根本没有（主仓主进程直接读文件）。
//
// T-236 §八：这两个变量原来叫 `mainFiles` / `mainLiterals`，输出文案写「主仓侧」，
// 但它们扫的一直是**本仓** `src/host`。名字骗了三个月的排期，改成 `host*`。
const hostFiles = walk(join(root, 'src/host'), ['.ts', '.tsx'])
const hostSrc = hostFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
const hostLiterals = new Set()
for (const m of hostSrc.matchAll(/['"]([a-z][a-z0-9-]*[:/][a-zA-Z0-9:/_.*-]+)['"]/g)) {
  if (CHANNEL_RE.test(m[1])) hostLiterals.add(m[1])
}

const runtimeFiles = walk(join(root, 'src/runtime'), ['.cs'])
const runtimeSrc = runtimeFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
const runtimeMethods = new Set()
for (const m of runtimeSrc.matchAll(/"([a-z][a-z0-9-]*\/[a-zA-Z0-9:/_.*-]+)"/g)) {
  runtimeMethods.add(m[1])
}

/**
 * 本仓宿主侧对这个 channel 有没有痕迹。返回 `host` / `worker` / 空串。
 *
 * `host` = `src/host` 下的 `.ts`（渠道运行时 + IPC handler）里有字面量；
 * `worker` = `src/runtime` 下的 `.cs` 注册了对应的 `ns/sub` 方法名。
 * **两者都不是「主仓有」** —— 主仓有没有是另一套量具（`main-repo-parity.mjs`）。
 */
function hostSideTrace(ch) {
  if (hostLiterals.has(ch)) return 'host'
  // `fs:read-file` 与 worker 的 `fs/read-file` 同形，只有第一个分隔符不同
  if (runtimeMethods.has(ch.replace(':', '/'))) return 'worker'
  return ''
}

// ── 4. 报告 ────────────────────────────────────────────────────────────────
const all = [...authoritative]
const covered = all.filter(rustHandles)
const missing = all.filter((c) => !rustHandles(c))
const missingLive = missing.filter((c) => callers.has(c))
const missingDead = missing.filter((c) => !callers.has(c))

const pct = ((covered.length / all.length) * 100).toFixed(1)
log(`权威分母 ${all.length}（messagepack-channel-routing.ts）`)
log(`壳侧已覆盖 ${covered.length}  (${pct}%)`)
log(`缺口 ${missing.length}  其中被真实调用 ${missingLive.length}、零调用方 ${missingDead.length}`)
log(`\nRust 字面量 ${rustLiterals.size} 条 / 前缀族 ${rustPrefixes.size} 个：${[...rustPrefixes].join(' ')}`)

log('\n=== 有真实调用方的缺口（按调用点数量降序）===')
const ranked = missingLive
  .map((c) => ({ channel: c, sites: callers.get(c), trace: hostSideTrace(c) }))
  .sort((a, b) => b.sites.length - a.sites.length || a.channel.localeCompare(b.channel))

const withTrace = ranked.filter((r) => r.trace)
const withoutTrace = ranked.filter((r) => !r.trace)
log(
  `本仓宿主侧有痕迹 ${withTrace.length} 条（宿主有代码，只差壳侧接线）；` +
    `未见痕迹 ${withoutTrace.length} 条（本仓谁都没写，先别动）`
)

for (const { channel, sites, trace } of withTrace) {
  log(`\n[${trace}] ${channel}   (${sites.length} 处)`)
  for (const s of sites.slice(0, 6)) log(`    ${s}`)
  if (sites.length > 6) log(`    … 另外 ${sites.length - 6} 处`)
}

if (withoutTrace.length > 0) {
  log('\n--- 本仓宿主侧未见痕迹 ---')
  log('渲染层在调，但 src/host 与 src/runtime 都没有这个功能。照着补等于自创语义，')
  log('先把整条链路（谁维护状态、谁响应）设计出来再说。')
  log('（**这一栏不代表主仓没有** —— 主仓对账走 main-repo-parity.mjs，T-236）')
  for (const { channel, sites } of withoutTrace) {
    log(`  ${channel.padEnd(34)} ${String(sites.length).padStart(2)} 处  ${sites[0]}`)
  }
}

log('\n=== 零调用方缺口（前缀归类）===')
const byPrefix = new Map()
for (const c of missingDead) {
  const p = c.split(':')[0] + ':*'
  byPrefix.set(p, (byPrefix.get(p) ?? 0) + 1)
}
for (const [p, n] of [...byPrefix].sort((a, b) => b[1] - a[1])) {
  log(`  ${p.padEnd(20)} ${n}`)
}

// ── 5. 分母外的通道（2026-11-06 补的盲区，2026-11-07 修泛型漏扫） ─────────────
// 上面那 365 只覆盖 `MESSAGEPACK_INVOKE_CHANNELS`。但 `window.api.invoke(ch)`
// 走的是 `toMessagePackChannel()` —— 它对**任何** channel 都直接拼 `:msgpack`
// （`src/shared/messagepack/binary-ipc.ts:118`），不查任何表。
// 所以不在 365 里的通道同样会被渲染层调进来，而审计完全看不见它们。
//
// ## 泛型参数里带 `[]` 会漏扫（第五个缺陷）
//
// 旧正则 `\.invoke\s*(?:<[^>()]*>)?` 想吃掉泛型，但 `invoke<LogFileInfo[]>('log:list-files')`
// 里的 `[` `]` 让它失配 —— 结果 `log:list-files` / `log:read-file` / `log:cleanup`
// **三条真实通道既不进分母、也不进「分母外」段，从报告里彻底蒸发**。
// 而壳侧 `bridge.rs:499-514` 明明已经实现了它们。
//
// 现在不再用正则啃泛型，改成「先定位 `.invoke(` 或 `.invoke<`，再从括号后取引号串」。
const INVOKE_HEAD = /\.invoke\s*(?:<)?/g
const outOfList = new Map()
for (const file of tsFiles) {
  const rel = relative(root, file).replace(/\\/g, '/')
  if (rel.endsWith('messagepack-channel-routing.ts') || rel.endsWith('channels.ts')) continue
  const src = readFileSync(file, 'utf8')
  for (const head of src.matchAll(INVOKE_HEAD)) {
    // 从 `.invoke` 之后找第一个 `(` —— 中间的泛型内容一律跳过，不管里面有多少 <>[]。
    const parenAt = src.indexOf('(', head.index + head[0].length)
    if (parenAt < 0) continue
    const tail = src.slice(parenAt + 1, parenAt + 200)
    const lit = tail.match(/^\s*['"]([a-z][a-z0-9-]*[:/][a-zA-Z0-9:/_.*-]+)['"]/)
    if (!lit) continue
    const ch = lit[1]
    if (!CHANNEL_RE.test(ch)) continue
    if (authoritative.has(ch)) continue
    const line = src.slice(0, head.index).split(/\r?\n/).length
    if (!outOfList.has(ch)) outOfList.set(ch, [])
    const site = `${rel}:${line}`
    if (!outOfList.get(ch).includes(site)) outOfList.get(ch).push(site)
  }
}

const outUnhandled = [...outOfList].filter(([ch]) => !rustHandles(ch))
log(
  `\n=== 分母外的 invoke 通道 ${outOfList.size} 条，其中壳侧未处理 ${outUnhandled.length} 条 ===`
)
for (const [ch, sites] of outUnhandled.sort((a, b) => b[1].length - a[1].length)) {
  log(`  ${ch}  (${sites.length} 处)  ${sites.slice(0, 3).join('  ')}`)
}

// ── 6. --json ────────────────────────────────────────────────────────────────
if (JSON_MODE) {
  console.log(
    JSON.stringify(
      {
        total: all.length,
        covered: covered.length,
        missing: missing.length,
        prefixes: [...rustPrefixes],
        rustLiterals: rustLiterals.size,
        live: ranked.map(({ channel, sites, trace }) => ({ channel, sites, mainTrace: trace })),
        dead: missingDead,
        outOfList: [...outOfList].map(([channel, sites]) => ({ channel, sites })),
        outUnhandled: outUnhandled.map(([channel, sites]) => ({ channel, sites }))
      },
      null,
      2
    )
  )
}
