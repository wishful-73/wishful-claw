// T-606 — 探测子进程必须隐藏控制台窗口。
//
// ── 为什么要有这个套件 ────────────────────────────────────────
//
// 壳是 `windows` 子系统（GUI，没有控制台）。Windows 的规则是：无控制台的进程 spawn
// 一个 **console 子系统**程序时，系统会给子进程新建一个控制台窗口。
//
// 这条规矩在 T-284 就吃过一次（worker 黑窗刷满日志），于是建了统一入口
// `src/tauri/src/proc.rs::hide_console`。worker / sidecar 正式启动 / es.exe / UWP 扫描
// 全都接上了 —— **只有两个「试跑探测」漏了**：
//
//   • `sidecar/node_probe.rs::probe_node_version`  → 每个 node 候选跑一次 `node -v`
//   • `pwsh_shell.rs::probe_pwsh_version`   → 每个 pwsh 候选跑一次取版本号
//
// 候选是「PATH 每个目录 + 常见安装位置」，所以冷启动时是**一连串**黑窗一闪而过
// （老大 2026-12-08 11:40：「弹了一大堆 cmd 的黑窗一晃而过就关了，非常不礼貌」）。
//
// 这个套件钉住：这两个探测函数体内必须出现 `hide_console`。
// 它防的不是「改坏」，是「**以后再加一个候选探测时又漏掉**」—— 那种漏法肉眼看不见，
// 只在干净机器的冷启动里闪一下，最容易一路混到用户手上。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 不能用 `import.meta.url`：esbuild 打成 CJS 后它是空的（T-587 踩过）。
// 产物落在 tests/probe-hide-console/out/program.cjs，所以从 out 往上三层才是仓库根。
const ROOT = join(__dirname, '..', '..', '..')

function read(...segments: string[]): string {
  return readFileSync(join(ROOT, ...segments), 'utf8')
}

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/**
 * 取出一个 Rust 函数的**函数体**（按大括号配对）。
 *
 * 不能用「从 `fn xxx` 截到下一条 `fn`」—— 本仓的注释很长，容易把下一个函数的
 * 注释也圈进来，那种弱切片会让「另一个函数接了 hide_console」被误当成这个函数接了。
 */
function functionBody(source: string, signature: string): string {
  const start = source.indexOf(signature)
  assert.ok(start >= 0, `找不到 \`${signature}\` —— 函数已改名或被删？`)
  const open = source.indexOf('{', start)
  assert.ok(open > start, `\`${signature}\` 后面找不到函数体起始 \`{\``)

  let depth = 0
  for (let i = open; i < source.length; i++) {
    const ch = source[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  throw new Error(`\`${signature}\` 的大括号不配对`)
}

// ── 1. 两个探测函数都必须隐藏控制台 ───────────────────────────────
// T-625 把 `probe_node` 改名成 `probe_node_version`（顺便把版本号带出来），
// 又从 `entry.rs` 搬到了 `node_probe.rs`（entry.rs 跌过 500 行）——
// 判据不变：**谁试跑谁藏窗**，所以这里跟着换路径与签名。
const nodeProbeRs = read('src', 'tauri', 'src', 'sidecar', 'node_probe.rs')
const pwshRs = read('src', 'tauri', 'src', 'pwsh_shell.rs')

const probeNodeBody = functionBody(nodeProbeRs, 'fn probe_node_version(')
check(
  /hide_console/.test(probeNodeBody),
  'T-606：probe_node 必须调 proc::hide_console —— node.exe 是 console 程序，' +
    '每个候选试跑都会新建一个控制台窗口（冷启动时就是「一大堆黑窗」）'
)
check(
  /spawn\(\)/.test(probeNodeBody),
  'probe_node 仍然要真的 spawn（T-564 §5：「文件在」不等于「能用」）—— 本单只加窗口标志，不动试跑逻辑'
)

const probePwshBody = functionBody(pwshRs, 'fn probe_pwsh_version(')
check(
  /hide_console/.test(probePwshBody),
  'T-606：probe_pwsh_version 必须调 proc::hide_console —— 与 probe_node 同一判据、同一处漏'
)
check(
  /spawn\(\)/.test(probePwshBody),
  'probe_pwsh_version 仍然要真的 spawn（版本号只能真跑一次才拿到）'
)

// ── 2. 标准流不能被顺手改掉 ────────────────────────────────────
// CREATE_NO_WINDOW 的语义是「不分配控制台」，**不掐标准流**（proc.rs 顶部注释已写明）。
// 但这两个函数是靠 stdout 读结果的，所以再钉一道：读数通路必须还在。
// 防的是后人为了「藏窗口」改成 Stdio::null() —— 那会让探测恒定失败。
check(
  /Stdio::piped\(\)/.test(probeNodeBody),
  'probe_node 的 stdout 必须仍是 piped —— 改成 null 就读不到 `node -v` 的输出，探测会恒定失败'
)
check(
  /Stdio::piped\(\)/.test(probePwshBody),
  'probe_pwsh_version 的 stdout 必须仍是 piped —— 它靠 stdout 拿版本号'
)

// ── 3. 统一入口本身没被删/改名 ──────────────────────────────────
const procRs = read('src', 'tauri', 'src', 'proc.rs')
check(
  /pub fn hide_console\b/.test(procRs),
  'proc::hide_console 是 T-284 建的统一入口，不许删/改名 —— 本单只是把两个漏网的调用点接进去'
)
check(
  /CREATE_NO_WINDOW/.test(procRs),
  'proc.rs 里必须有 CREATE_NO_WINDOW（0x0800_0000）—— 真正让窗口消失的是这个 flag'
)

// ── 4. 故意不藏的那几处，别被「顺手统一」掉 ──────────────────────
// 这三处拉的是**用户主动选中**的程序：用户选了 cmd / .bat 就是想要那个窗口，
// 替他藏掉等于把功能弄坏（proc.rs:26 已定过这个口径）。
for (const [path, label] of [
  [['src', 'tauri', 'src', 'bridge', 'external.rs'], 'bridge/external.rs'],
  [['src', 'tauri', 'src', 'launcher', 'launch.rs'], 'launcher/launch.rs']
] as Array<[string[], string]>) {
  const body = functionBody(read(...path), 'fn spawn_detached(')
  check(
    !/hide_console/.test(body),
    `${label} 的 spawn_detached **不该**加 hide_console —— 它拉的是用户主动选中的程序，` +
      '藏掉窗口等于把功能弄坏（proc.rs 顶部注释的既定口径）'
  )
}

console.log(`passed: ${checks}`)
