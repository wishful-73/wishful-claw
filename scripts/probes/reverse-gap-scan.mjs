/*
 * 反向链路覆盖盘查（worker → 壳，只读）。
 *
 * ## 两个方向不一样，别混为一谈
 *
 * | 方向 | 谁发起 | 例子 | 已有工具 |
 * |---|---|---|---|
 * | **正向** | 渲染层 → 壳 | `invoke('fs:read-file')` | `ipc-gap-scan.mjs` |
 * | **反向** | worker 里的 C# → 壳 | `agent/reverse-request` `method=mcp:call-tool` | 本文件 |
 *
 * `ipc-gap-scan.mjs` 只扫渲染层调用点，**完全看不见反向链路**。
 * 于是「覆盖率 48.8%」给人一个错觉：剩下的只是些边角通道。
 * 实际上反向那半边更严重 —— 反向缺一条，就有一个 **agent 工具**瘸着，
 * 而 agent 拿到的是「Tauri 壳尚未实现该反向请求」，它只会以为工具坏了。
 *
 * ## 判据
 *
 * 1. **C# 侧会不会发**：`src/runtime/**\/*.cs` 里出现该 method 字符串字面量
 * 2. **壳侧接没接**：出现下列任一即算接上
 *    - `reverse.rs` 的 `RENDERER_METHODS`（转渲染端处理，如 `browser/tool-request`）
 *    - `reverse.rs` / `desktop/*.rs` / `notify.rs` / `channel.rs` 里的字面量
 * 3. **主仓 Electron 有没有**：`src/main/ipc/reverse-handlers/index.ts` 及
 *    `native-agent-runtime.ts` —— 有 ⇒ 该搬；没有 ⇒ 主仓也是 stub，不算我们的账
 *
 * ## 已知噪声
 *
 * `image/png`、`image/jpeg` 这些是 **MIME 类型**不是反向 method，
 * `project:cowork`、`goal:run-state` 是日志域前缀。`NOISE` 里列出来排除，
 * 别为了让数字好看去动判据 —— 宁可多报，不可漏报。
 *
 * 用法: node scripts/probes/reverse-gap-scan.mjs [--json]
 */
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

/** 首段是宿主能力域的形状：`a:b` / `a/b` */
const DOMAINS =
  'mcp|ssh|terminal|cron|image|window|plugin|extension|team|notify|ask-user|plan|goal|sub-agent|skill-management|project|session-follow-up|sandbox|vision|browser'
const METHOD_RE = new RegExp(`["']((?:${DOMAINS})[:/][A-Za-z0-9:/\\._-]+)["']`, 'g')

/** MIME 类型 / 日志域前缀，不是反向 method */
const NOISE = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/x-icon',
  'image/svg+xml',
  'project:cowork',
  'project:ssh:',
  'goal:run-state',
  'goal/live'
])

/**
 * worker **内部模块**注册的方法名，不是反向请求。
 *
 * `WishfulClaw.Worker/Modules/*.cs` 里 `context.Register("goal/pause", …)`
 * 注册的是「壳 → worker」的**正向**方法，和本文件的「反向」正好相反。
 * 不剔掉它们，报出来就是一堆假缺口 —— 第一版实测把 `goal/*` 5 条、
 * `extension/*` 10 条全算成「主仓反向也没实现」，而它们压根不用走反向。
 *
 * 判据：扫描 `context.Register("…")` 的第一个参数。
 */
const workerInternal = new Set()
for (const file of walk(join(root, 'src/runtime'), ['.cs'])) {
  const source = readFileSync(file, 'utf8')
  for (const m of source.matchAll(/context\.Register\(\s*["']([^"']+)["']/g)) {
    workerInternal.add(m[1])
  }
}

// ── 1. C# 侧会发什么 ────────────────────────────────────────────────────────
const csFound = new Map()
for (const file of walk(join(root, 'src/runtime'), ['.cs'])) {
  const source = readFileSync(file, 'utf8')
  const rel = relative(root, file).replace(/\\/g, '/')
  for (const m of source.matchAll(METHOD_RE)) {
    const method = m[1]
    if (NOISE.has(method)) continue
    if (workerInternal.has(method)) continue
    if (!csFound.has(method)) csFound.set(method, [])
    const site = `${rel}:${source.slice(0, m.index).split(/\r?\n/).length}`
    if (!csFound.get(method).includes(site)) csFound.get(method).push(site)
  }
}

// ── 2. 壳侧接没接 ──────────────────────────────────────────────────────────
//
// 判据只有一个：**`reverse.rs` 里有没有一条路径能命中这个 method**。
//
// ## 为什么不能拿别的 `.rs` 的字面量当证据（踩过两次）
//
// 版一：硬编码 7 个文件（含 `channel.rs` / `notify.rs` / `desktop/*`），
// 于是 `ssh:exec`、`notify:desktop` 这些**正向**通道的字面量被当成反向已接 ——
// 它们走的是 `bridge.rs::handle`，跟 worker 发起的反向请求毫无关系。
//
// 版二：干脆扫全部 `.rs`，想把漏掉 `cron.rs` 的问题一并修掉。结果更糟 ——
// `cron:add` / `cron:delete` / `cron:list` / `cron:update` 明明是缺口
// （`cron.rs::handle` 只被 `bridge.rs:421` 正向调用，`reverse.rs` 里
// **一次都没提过 cron**），却因为 `cron.rs` 里有这些字面量被洗白成「已接」。
//
// 两次教训是同一个：**一个 method 接没接，取决于反向入口能不能路由到它，
// 不取决于全仓库哪个角落写过这个字符串。**
//
// ## 反向能接的三条路
//
// 1. `reverse.rs` 里的 `RENDERER_METHODS` 常量（转渲染端处理）
// 2. `reverse.rs` 里的 `if method == "…"` / `match method` 字面量
// 3. **前缀族**：`reverse.rs` 可达的模块里有 `starts_with("plugin:feishu:")`
//    这类判据（`channel.rs::is_channel_tool` 就是，T-160）
//
// 3 必须限定在「`reverse.rs` 引用过的模块」内 —— 否则又回到版一那种污染。
const reverseSource = readFileSync(join(root, 'src/tauri/src/reverse.rs'), 'utf8')

/** `reverse.rs` 自己引用的模块（`crate::foo`），只取 `src/tauri/src/foo.rs` 存在的。 */
const reverseModules = []
for (const m of reverseSource.matchAll(/crate::([a-z_]+)/g)) {
  const name = m[1]
  if (reverseModules.includes(name)) continue
  const candidates = [`src/tauri/src/${name}.rs`, `src/tauri/src/${name}/mod.rs`]
  for (const rel of candidates) {
    try {
      readFileSync(join(root, rel))
      reverseModules.push(name)
      break
    } catch {
      /* 不是文件模块（如 `crate::desktop` 是目录），下一轮再试 */
    }
  }
}

/** 前缀族只在 reverse 可达模块里收 —— 加上 `reverse.rs` 自身。 */
const reversePrefixSources = [reverseSource]
for (const name of reverseModules) {
  const dir = join(root, 'src/tauri/src', name)
  const files = []
  try {
    // 文件模块
    files.push(join(root, 'src/tauri/src', `${name}.rs`))
    readFileSync(files[0])
  } catch {
    files.length = 0
  }
  if (files.length === 0) {
    // 目录模块：`src/tauri/src/<name>/**/*.rs`
    try {
      files.push(...walk(dir, ['.rs']))
    } catch {
      continue
    }
  }
  for (const file of files) {
    try {
      reversePrefixSources.push(readFileSync(file, 'utf8'))
    } catch {
      /* 读不到就跳过 */
    }
  }
}

/**
 * 前缀族：`starts_with("plugin:feishu:")` 这类一条覆盖一片的写法。
 *
 * 只认含 `:` 或 `/` 的前缀 —— 全树实测 11 个这样的字面量，全是通道前缀
 * （`plugin:weixin:` / `git:` / `pane:` / `update:` / `session-follow-up:`）
 * 或非 method 的协议串（`http://` / `data:image/png;base64,`），后者不会撞上。
 */
const reversePrefixes = []
for (const source of reversePrefixSources) {
  for (const m of source.matchAll(/starts_with\(\s*"([^"]+)"\s*\)/g)) {
    if (/[:/]/.test(m[1]) && !reversePrefixes.includes(m[1])) reversePrefixes.push(m[1])
  }
}

/**
 * 判据函数式的前缀族：`crate::desktop::is_desktop_method(&method)`。
 *
 * 除了 `starts_with`，反向路由还有第二种「一条覆盖一片」的写法 —— 把判断
 * 收进模块里的 `is_*_method` / `handle_reverse` 函数，函数体里是字面量列表。
 * 只看 `reverse.rs` 会把这些全判成缺口。
 *
 * 只对**判据函数所在的模块**收字面量，不收整个文件树：`desktop/mod.rs` 里的
 * 字面量本来就全是反向 method（那个模块没有正向入口），而 `channel.rs` 那种
 * 正反混住的文件靠 `starts_with` 已经是准的，不能整文件收。
 */
const judgeModules = new Set()
for (const m of reverseSource.matchAll(/crate::([a-z_]+)::(?:is_[a-z_]*method|handle_reverse)\b/g)) {
  judgeModules.add(m[1])
}
for (const name of judgeModules) {
  const candidates = [`src/tauri/src/${name}.rs`, `src/tauri/src/${name}/mod.rs`]
  for (const rel of candidates) {
    try {
      reversePrefixSources.push(readFileSync(join(root, rel), 'utf8'))
      break
    } catch {
      /* 目录模块，下面统一处理 */
    }
  }
  try {
    for (const file of walk(join(root, 'src/tauri/src', name), ['.rs'])) {
      reversePrefixSources.push(readFileSync(file, 'utf8'))
    }
  } catch {
    /* 不是目录模块 */
  }
}

/** 判据模块里的字面量（`"desktop:click"` 这种）也算已接。 */
const judgeLiterals = new Set()
for (const name of judgeModules) {
  const files = []
  for (const rel of [`src/tauri/src/${name}.rs`, `src/tauri/src/${name}/mod.rs`]) {
    try {
      files.push(readFileSync(join(root, rel), 'utf8'))
    } catch {
      /* 跳过 */
    }
  }
  try {
    for (const file of walk(join(root, 'src/tauri/src', name), ['.rs'])) {
      files.push(readFileSync(file, 'utf8'))
    }
  } catch {
    /* 不是目录模块 */
  }
  for (const source of files) {
    for (const m of source.matchAll(/["']([a-z][a-z0-9-]*[:/][A-Za-z0-9:/\\._-]+)["']/g)) {
      judgeLiterals.add(m[1])
    }
  }
}

function rustHandles(method) {
  if (reverseSource.includes(`"${method}"`)) return true
  if (judgeLiterals.has(method)) return true
  return reversePrefixes.some((prefix) => method.startsWith(prefix))
}

// ── 3. 主仓 Electron 反向分发有没有 ────────────────────────────────────────
//
// 只看反向下发的那几个文件，不扫整个 `src/main` —— 正向 handler 里
// 同名 channel 会糊掉结论（`plugin:exec` 正向有、反向才有意义）。
const mainReverse = [
  'src/main/ipc/reverse-handlers/index.ts',
  'src/main/ipc/reverse-handlers/cron-reverse-handler.ts',
  'src/main/ipc/reverse-handlers/image-reverse-handler.ts',
  'src/main/ipc/reverse-handlers/terminal-reverse-handler.ts',
  'src/main/ipc/reverse-handlers/window-capture-handler.ts',
  'src/main/ipc/reverse-handlers/stub-reverse-handler.ts',
  'src/main/ipc/native-agent-runtime.ts'
]
  .map((f) => {
    try {
      return readFileSync(join(root, f), 'utf8')
    } catch {
      return ''
    }
  })
  .join('\n')

// 主仓 stub handler 明确没实现的两条，不算缺口
const MAIN_STUBS = new Set(['extension:execute-js-tool', 'team:send-message'])
function mainHandles(method) {
  if (MAIN_STUBS.has(method)) return false
  if (/^(cron|image):/.test(method)) return true // 主仓按前缀分发给 cron / image handler
  if (/^plugin:(feishu|weixin):/.test(method)) return true // channelPluginMethods 集合
  return mainReverse.includes(`'${method}'`) || mainReverse.includes(`"${method}"`)
}

// ── 4. 报告 ────────────────────────────────────────────────────────────────
const rows = [...csFound]
  .map(([method, sites]) => ({
    method,
    sites,
    rust: rustHandles(method),
    main: mainHandles(method)
  }))
  .sort((a, b) => a.method.localeCompare(b.method))

const missing = rows.filter((r) => !r.rust)
const shouldPort = missing.filter((r) => r.main)
const mainAlsoMissing = missing.filter((r) => !r.main)

log(`C# 侧会发的反向 method ${rows.length} 条`)
log(`壳侧已接 ${rows.length - missing.length} 条`)
log(
  `缺口 ${missing.length} 条 → 主仓有实现、该搬 ${shouldPort.length} 条` +
    `；主仓也没有 ${mainAlsoMissing.length} 条`
)

const byDomain = new Map()
for (const r of shouldPort) {
  const domain = r.method.split(/[:/]/)[0]
  if (!byDomain.has(domain)) byDomain.set(domain, [])
  byDomain.get(domain).push(r)
}

log(`\n=== 该搬的（按域）===`)
for (const [domain, list] of [...byDomain].sort((a, b) => b[1].length - a[1].length)) {
  log(`\n${domain}:*  ${list.length} 条`)
  for (const r of list) log(`  ${r.method.padEnd(38)} ${r.sites[0]}`)
}

if (mainAlsoMissing.length) {
  log(`\n=== 主仓反向分发也没有（照搬不了）===`)
  for (const r of mainAlsoMissing) log(`  ${r.method.padEnd(38)} ${r.sites[0]}`)
}

log(`\n=== 已接上的 ${rows.length - missing.length} 条 ===`)
log(
  '  ' +
    rows
      .filter((r) => r.rust)
      .map((r) => r.method)
      .join('  ')
)

if (JSON_MODE) {
  console.log(
    JSON.stringify(
      {
        total: rows.length,
        covered: rows.filter((r) => r.rust).map((r) => r.method),
        toPort: shouldPort,
        mainAlsoMissing,
        byDomain: Object.fromEntries([...byDomain].map(([k, v]) => [k, v.map((r) => r.method)]))
      },
      null,
      2
    )
  )
}
