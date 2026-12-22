// T-671 — html-viewer 预览 iframe 的沙箱口径对齐上游 dsh。
//
// ── 为什么要有这个套件 ────────────────────────────────────────
//
// `HtmlViewer` 的 preview 模式把预览内容写进 `iframe.srcdoc`。srcdoc 文档的 origin
// 继承自父文档，所以 `sandbox="allow-scripts allow-same-origin"` 同时给了脚本执行
// 和同源访问 —— 预览文档能摸到宿主页面的 cookie / localStorage。
//
// 上游官方 dsh 的预览类沙箱 iframe 只给 `allow-scripts`（无 `allow-same-origin`，
// 见 T-669 对照：`extension-tool-renderers.tsx` 一类）。本闸钉住：
//   1. 预览 iframe 仍带 `sandbox`，且带 `allow-scripts`（脚本预览不能被顺手关掉）；
//   2. `sandbox` 不含 `allow-same-origin`；
//   3. renderer 源码里的 `.tsx` 只有这一处 iframe sandbox 的 `allow-same-origin` 不许回流（扫描范围为 `src/renderer/src`）。

import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// 产物落在 tests/html-viewer-sandbox/out/program.cjs，从 out 往上三层才是仓库根。
const ROOT = join(__dirname, '..', '..', '..')

function read(...segments: string[]): string {
  return readFileSync(join(ROOT, ...segments), 'utf8')
}

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

const source = read('src', 'renderer', 'src', 'lib', 'preview', 'viewers', 'html-viewer.tsx')

const sandboxMatch = source.match(/sandbox="([^"]*)"/)
check(sandboxMatch, 'html-viewer.tsx 的预览 iframe 必须保留 `sandbox` 属性 —— 绝不能删掉沙箱')
const sandboxTokens = sandboxMatch![1].split(/\s+/).filter(Boolean)

check(
  sandboxTokens.includes('allow-scripts'),
  'T-671：预览 iframe 仍要 `allow-scripts` —— 本地 HTML 预览靠内联脚本才能跑'
)
check(
  !sandboxTokens.includes('allow-same-origin'),
  'T-671：`allow-same-origin` 必须去掉 —— srcdoc 的 origin 继承自父文档，' +
    '同时给 allow-scripts + allow-same-origin 等于预览文档能同源访问宿主（上游只给 allow-scripts）'
)

// ── 反向巡检：全仓 .tsx 不许再出现 iframe 的 allow-same-origin ──────────
function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (name.endsWith('.tsx')) out.push(full)
  }
}

const tsxFiles: string[] = []
walk(join(ROOT, 'src', 'renderer', 'src'), tsxFiles)
const offenders = tsxFiles
  .filter((f) => /sandbox\s*=\s*["'][^"']*allow-same-origin/.test(readFileSync(f, 'utf8')))
  .map((f) => relative(ROOT, f))
check(
  offenders.length === 0,
  `T-671：renderer 的 .tsx 里不应再有 iframe sandbox 带 allow-same-origin，` +
    `发现：${offenders.join(', ')}`
)

console.log(`passed: ${checks}`)
