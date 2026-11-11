/**
 * T-274-B 工具面「声明 ready → 实际有实现」静态对账。
 *
 * ## 为什么要有这个：dev 测了 22/84，剩下的不能算通
 *
 * T-274 那份盘点实测 22 项，其余 58 项写「通路已由同类证明，边际收益低」跳过。
 * **未测 ≠ 通过。** 而逐个点按钮既慢又只覆盖点过的那几个。
 *
 * 真正能全扫的判据是静态的：
 *
 *   每个工具在 C# executor 里发一个**方法名** → 壳侧必须有一条路径接住它
 *   （`reverse.rs` 的显式分支 / `RENDERER_METHODS` 白名单 / `desktop::METHODS`）
 *
 * 接不住的会掉进 `reverse.rs:491` 的兜底，回 `Tauri 壳尚未实现该反向请求：X`。
 * **这条兜底跑一次就是一次「声明 ready、实际炸」**，而 agent 拿到它只会以为工具坏了。
 *
 * ## 判据
 *
 * 对每个从 C# 侧发出的方法名，判它能不能被接住：
 *
 * | 路径 | 判法 |
 * |---|---|
 * | `reverse.rs` 显式 `if` 分支 | 方法名以该分支的字面量/前缀开头 |
 * | `RENDERER_METHODS` | 精确命中白名单 |
 * | `desktop::METHODS` | 精确命中（走 `is_desktop_method` 分支） |
 * | `ssh:` / `cron:` / `mcp:` 等前缀分支 | 前缀命中 |
 *
 * ## 用法
 *
 *   node scripts/probes/tool-routing-parity.mjs [--json]
 *
 * 退出码：0 = 全部有落点；1 = 有方法名落兜底（= 真缺口）；2 = 文件读不到
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const AS_JSON = process.argv.includes('--json')

const read = (p) => {
  try {
    return readFileSync(join(REPO, p), 'utf8')
  } catch {
    return null
  }
}

// ── ① 收集壳侧能接住的方法（三个来源） ──────────────────────────────

const reverseSrc = read('src/tauri/src/reverse.rs')
if (!reverseSrc) {
  console.log('读不到 src/tauri/src/reverse.rs')
  process.exit(2)
}

/** `RENDERER_METHODS` 白名单里的精确名。 */
function rendererMethods(src) {
  const m = src.match(/const RENDERER_METHODS: &\[&str\] = &\[([\s\S]*?)\n\];/)
  if (!m) return []
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
}

/**
 * `reverse.rs` 里每个分派分支。
 *
 * ## 为什么每条都带 `present`
 *
 * 初版只写 `{ kind, value }`，判据是「方法名能不能匹配上这个表」——
 * **那是假判据**：把 `reverse.rs` 里 `if method.starts_with("ssh:")` 整行删掉，
 * 表里还留着 `ssh:`，量具照样报「0 缺口」。
 *
 * 实测抓到的：故意把分支改成 `zzz-disabled:` 后跑，仍 `exit=0`。
 * **一个删了代码还不报警的量具，比没有量具更坏** —— 它会让人相信已经修好了。
 *
 * 所以每条分支必须先在**源码里找到自己**（`present`），找不到就作废，
 * 匹配到它的方法一律算落兜底，同时报一条「量具表与源码不符」。
 */
const REVERSE_BRANCHES = [
  {
    name: 'is_renderer_method',
    kind: 'whitelist',
    present: /if is_renderer_method\(&method\)/
  },
  {
    name: 'notify:desktop',
    kind: 'exact',
    value: 'notify:desktop',
    present: /if method == "notify:desktop"/
  },
  {
    name: 'is_desktop_method',
    kind: 'desktopMethods',
    present: /if crate::desktop::is_desktop_method\(&method\)/
  },
  {
    name: 'plugin:exec / is_channel_tool',
    kind: 'prefix',
    value: 'plugin:',
    present: /if method == "plugin:exec" \|\| crate::channel::is_channel_tool\(&method\)/
  },
  {
    name: 'mcp:*',
    kind: 'prefix',
    value: 'mcp:',
    present: /if method\.starts_with\("mcp:"\)/
  },
  {
    name: 'terminal:*',
    kind: 'prefix',
    value: 'terminal:',
    present: /if method == "terminal:start" \|\| method == "terminal:read" \|\| method == "terminal:stop"/
  },
  {
    name: 'cron:*',
    kind: 'prefix',
    value: 'cron:',
    present: /if method\.starts_with\("cron:"\)/
  },
  {
    name: 'image:generate',
    kind: 'exact',
    value: 'image:generate',
    present: /if method == "image:generate"/
  },
  // T-274-B 新增：ssh 整域透传（`ssh.rs` 早就有，只是没挂反向）
  {
    name: 'ssh:*',
    kind: 'prefix',
    value: 'ssh:',
    present: /if method\.starts_with\("ssh:"\)/
  },
  // T-274-B 新增：照抄主仓 stub 的业务失败，避免落兜底被误读成「壳瘸了」
  {
    name: 'extension:execute-js-tool',
    kind: 'exact',
    value: 'extension:execute-js-tool',
    present: /if method == "extension:execute-js-tool"/
  }
]

// 源码里找不到自己的分支一律作废 —— 见上面 `present` 的注释。
const liveBranches = REVERSE_BRANCHES.filter((b) => b.present.test(reverseSrc))
const deadBranches = REVERSE_BRANCHES.filter((b) => !b.present.test(reverseSrc))

const rendererSet = new Set(rendererMethods(reverseSrc))

/** `desktop/mod.rs` 的 METHODS 表。 */
function desktopMethods() {
  const src = read('src/tauri/src/desktop/mod.rs')
  if (!src) return []
  const m = src.match(/pub const METHODS: &\[&str\] = &\[([\s\S]*?)\n\];/)
  if (!m) return []
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
}
const desktopSet = new Set(desktopMethods())

/** 判定一个方法名能不能被接住；返回接住它的分支名，接不住返回 null。 */
function routeOf(method) {
  for (const b of liveBranches) {
    if (b.kind === 'whitelist' && rendererSet.has(method)) return b.name
    if (b.kind === 'exact' && method === b.value) return b.name
    if (b.kind === 'prefix' && method.startsWith(b.value)) return b.name
    if (b.kind === 'desktopMethods' && desktopSet.has(method)) return b.name
  }
  return null
}

// ── ② 收集 C# executor 发出的方法名 ────────────────────────────────

const RUNTIME = 'src/runtime/WishfulClaw.Agent'

function walk(dir, out = []) {
  let items
  try {
    items = readdirSync(dir)
  } catch {
    return out
  }
  for (const it of items) {
    const full = join(dir, it)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(full, out)
    else if (it.endsWith('.cs')) out.push(full)
  }
  return out
}

const csFiles = walk(join(REPO, RUNTIME))

/**
 * 只认**真正发反向请求**的那几种调用形态。
 *
 * 初版用「抠所有像 `a:b` 的字面量」的办法，把三类东西误抓成缺口：
 *
 * | 误抓 | 实际是什么 |
 * |---|---|
 * | `goal:run-state` | `context.EmitEventAsync("goal:run-state", …)` —— **发事件**，不回执 |
 * | `project:cowork` | 可见性上下文标签（`ToolVisibilityPolicy` 的 `ctxStr` 匹配串） |
 * | `plugin:feishu:*` | 业务通道名，最终走 `plugin:exec` 转给 sidecar |
 *
 * 真正的反向请求统一走 `AgentRuntimeReverseRequests.RequestAsync(context, "<方法名>", …)`。
 * 所以先定位这个调用，再取它**紧跟着的那个字符串参数**。
 */
const CALL_SITES = [
  /AgentRuntimeReverseRequests\s*\.\s*RequestAsync\s*\(\s*[^,]+,\s*"([^"]+)"/g,
  /InvokeMainAsync\s*\(\s*[^,]+,\s*"([^"]+)"/g,
  /InvokeRendererAsync\s*\(\s*[^,]+,\s*"([^"]+)"/g
]

const where = new Map()

for (const f of csFiles) {
  const src = readFileSync(f, 'utf8')
  for (const re of CALL_SITES) {
    re.lastIndex = 0
    for (const m of src.matchAll(re)) {
      const method = m[1]
      if (!where.has(method)) where.set(method, new Set())
      where.get(method).add(f.split(/[\\/]/).pop())
    }
  }
}

// ── ③ 对账 ─────────────────────────────────────────────────────────

const rows = [...where.entries()]
  .map(([method, files]) => ({
    method,
    route: routeOf(method),
    files: [...files].sort()
  }))
  .sort((a, b) => (a.route ? 1 : 0) - (b.route ? 1 : 0) || a.method.localeCompare(b.method))

const missing = rows.filter((r) => !r.route)
const covered = rows.filter((r) => r.route)

if (AS_JSON) {
  console.log(JSON.stringify({ total: rows.length, missing, covered, deadBranches: deadBranches.map((b) => b.name) }, null, 2))
} else {
  console.log('')
  console.log(`== 工具面路由对账（C# 发出 ${rows.length} 个方法名）==`)
  console.log(`  有落点 ${covered.length} / 落兜底 ${missing.length}`)
  console.log('')

  // 表与源码不符 —— 这条比缺口更该先看：量具自己已经不可信了
  if (deadBranches.length) {
    console.log('🔧 量具表与源码不符（下面这些分支在 reverse.rs 里找不到对应代码）')
    for (const b of deadBranches) {
      console.log(`  ${b.name}  —— 期望匹配 ${b.present}`)
    }
    console.log('  ⇒ 匹配到它们的请求已被按「落兜底」处理。改完 reverse.rs 记得同步这里。')
    console.log('')
  }

  if (missing.length) {
    console.log('❌ 落兜底（真缺口：声明能用，一调就报「Tauri 壳尚未实现」）')
    for (const r of missing) {
      console.log(`  ${r.method}`)
      console.log(`      来自 ${r.files.join(', ')}`)
    }
    console.log('')
  }

  // 按分支汇总，便于一眼看覆盖面
  const byRoute = new Map()
  for (const r of covered) {
    if (!byRoute.has(r.route)) byRoute.set(r.route, [])
    byRoute.get(r.route).push(r.method)
  }
  console.log('✅ 有落点（按接住它的分支归组）')
  for (const b of REVERSE_BRANCHES) {
    const list = byRoute.get(b.name)
    if (!list) continue
    console.log(`  ${b.name}  (${list.length})`)
    for (const m of list) console.log(`      ${m}`)
  }
  console.log('')
}

// ── ④ 自检：reverse.rs 里出现了本脚本没登记的分支 ──────────────────
//
// 防止「加了新分支但量具不知道」⇒ 误报缺口。只提示，不改退出码。
//
// 只扫**恰好 4 个空格缩进**的 `if` —— 那是分派函数的顶层分支。
// 初版用 `^\s*` 会连 `spawn_blocking` / `and_then` 闭包里的嵌套 `if let` 一起抓，
// 实测误报 8 条，把「有 0 个新分支」说成「有 8 个」，自检本身就不敢信了。

// 只扫分派函数体内的顶层分支：从 `// ── 渲染端这一路 ──` 起，到兜底日志前止。
// 之外的同缩进 `if` 属于闭包内部，不是路由分支。
const dispatchFrom = reverseSrc.indexOf('// ── 渲染端这一路 ──')
const dispatchTo = reverseSrc.indexOf('// ── 其余两路（主进程 method）尚未实现 ──')
const dispatchBody =
  dispatchFrom >= 0 && dispatchTo > dispatchFrom
    ? reverseSrc.slice(dispatchFrom, dispatchTo)
    : ''
const branchHints = [...dispatchBody.matchAll(/^ {4}if\s+(.+?)\s*\{$/gm)].map((m) => m[1])
const known = [
  /is_renderer_method/,
  /method\s*==\s*"notify:desktop"/,
  /is_desktop_method/,
  /"plugin:exec"/,
  /starts_with\("mcp:"\)/,
  /"terminal:start"/,
  /starts_with\("cron:"\)/,
  /"image:generate"/,
  /starts_with\("ssh:"\)/,
  /"extension:execute-js-tool"/
]
const unknown = branchHints.filter((h) => !known.some((k) => k.test(h)))
if (unknown.length && !AS_JSON) {
  console.log('⚠️ reverse.rs 里有本量具没登记的分支，可能有新落点未计入：')
  for (const u of unknown) console.log('    if ' + u.trim())
  console.log('  （更新 REVERSE_BRANCHES 后再跑，否则缺口数会偏高）')
  console.log('')
}

// 死分支本身就是失败 —— 那是「量具说能接、源码里没有」。
// 只报缺口不管死分支的话，删代码 + 改表就能把红变绿，等于没有判据。
process.exit(missing.length || deadBranches.length ? 1 : 0)
