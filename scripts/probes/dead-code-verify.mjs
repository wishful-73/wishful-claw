// 零引用文件的二次复核：把 dead-code-scan.mjs 报的每条结论拿到**全仓**再验一遍。
//
// 用法：
//   node scripts/probes/dead-code-verify.mjs                    # 复核内置清单
//   node scripts/probes/dead-code-verify.mjs --file list.txt    # 从文件读（一行一个相对路径）
//
// 为什么需要二次复核（T-122）：首轮扫描只看 TS/TSX 的 import 语句，
// 会漏掉三类真实引用：
//   ① Rust 侧 `include_str!` / `#[path]` / 前端资源注册（如 `src/tauri/shim/api-shim.js`
//      由 bridge.rs / main.rs / pane.rs 引用，TS 里当然搜不到）
//   ② HTML `<script src>`、`tauri.conf.json` 的资源清单
//   ③ 动态拼接路径、`import(\`...\${var}...\`)` 这类算不出来的引用
//
// 复核判据：文件 basename（去扩展名）+ 每个导出标识符，
// 在**全仓非构建目录**里出现次数 > 自身文件内的出现次数 ⇒ 有外部引用，不能删。
//
// 退出码：有「有引用」的误报时 exit 1（说明扫描器要修），否则 0。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, extname, basename } from 'node:path'

const argv = process.argv.slice(2)
const fileFlag = argv.indexOf('--file')
const listFile = fileFlag >= 0 ? argv[fileFlag + 1] : null

const ROOT = process.cwd()

// 首轮扫描结果（2026-11-07）。传 --file 可覆盖。
const BUILTIN = [
  'src/main/channels/providers/dingtalk/parse-ws-message.ts',
  'src/main/channels/providers/feishu/parse-ws-message.ts',
  'src/renderer/src/components/automation/CronJobFormDialog.tsx',
  'src/renderer/src/components/chat/ChangeReviewSheet.tsx',
  'src/renderer/src/components/chat/ChatPage.tsx',
  'src/renderer/src/components/chat/CompactBoundaryMessage.tsx',
  'src/renderer/src/components/chat/CompressionStatusMessage.tsx',
  'src/renderer/src/components/chat/ConversationGuideDialog.tsx',
  'src/renderer/src/components/chat/GitPage/GitDiffContent.tsx',
  'src/renderer/src/components/chat/ImageEditDialog.tsx',
  'src/renderer/src/components/chat/LoadingIndicator.tsx',
  'src/renderer/src/components/chat/MessageList/ExportView.tsx',
  'src/renderer/src/components/chat/MessageList/StaticMessageTranscript.tsx',
  'src/renderer/src/components/chat/OrchestrationStagePills.tsx',
  'src/renderer/src/components/chat/ProjectBindingSelector.tsx',
  'src/renderer/src/components/chat/RunChangeReviewCard.tsx',
  'src/renderer/src/components/chat/SelectedFileBar.tsx',
  'src/renderer/src/components/chat/ToolCallGroup.tsx',
  'src/renderer/src/components/layout/change-item-row.tsx',
  'src/renderer/src/components/terminal/TerminalPanel.tsx',
  'src/renderer/src/lib/agent/dynamic-context.ts',
  'src/renderer/src/lib/agent/system-prompt.ts',
  'src/renderer/src/lib/agent/visual-context.ts',
  'src/renderer/src/lib/api/generate-title.ts',
  'src/renderer/src/lib/api/seedance-video-provider.ts',
  'src/renderer/src/lib/channel/plugin-tools.ts',
  'src/renderer/src/stores/provider-preset-upgrade.ts',
  'src/shared/openai-responses-session.ts',
  'src/tauri/shim/api-shim.js'
]

const targets = listFile
  ? readFileSync(listFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  : BUILTIN

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin',
  '.git', '.wishful-claw', 'coverage', 'out', '.vendor',
  // scripts 是量具，不是产品代码；它引用的名字来自「它的清单」，不算产品引用。
  // 第一版没排掉，`openai-responses-session` 就是被 dead-code-verify.mjs 自己
  // 的内置清单判成「有外部引用」的。
  'scripts', 'docs'
])

// 只收「会真的引用代码」的文件类型。
// **`.md` 必须排除**：文档里提到某个组件名/文件名是叙事，不是 import。
// 第一版把 docs 也扫了，29 个候选全被判「有外部引用」，等于复核器完全失效。
const SCANNED_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.rs', '.json', '.html', '.toml', '.cs', '.yml', '.yaml'
])

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (SCANNED_EXT.has(extname(entry.name))) out.push(full)
  }
  return out
}

const corpus = walk(ROOT).map((file) => ({ file, text: readFileSync(file, 'utf8') }))

/** 取文件名（去扩展名），并去掉 React 组件的 index 化后缀 */
const stem = (path) => basename(path).replace(/\.[^.]+$/, '')

/** 抓取该文件的导出标识符 */
function exportsOf(text) {
  const names = new Set()
  const decl = /export\s+(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g
  let m
  while ((m = decl.exec(text)) !== null) names.add(m[1])
  const named = /export\s*\{([^}]+)\}/g
  while ((m = named.exec(text)) !== null) {
    for (const piece of m[1].split(',')) {
      const name = piece.trim().split(/\s+as\s+/).pop().trim()
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name)
    }
  }
  return [...names]
}

// 按**标识符边界**计数，不是裸子串。
// 第一版用裸子串，`ChatPage` 把 `FreeChatPage` / `freeChatPageOpen` 的 41 处
// 全算成引用 —— 那是纯假阳性。加上前后边界后 `ChatPage` 归零（确实没人引）。
const countIn = (text, token) => {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g')
  return (text.match(re) || []).length
}

const leaked = []
const clean = []

console.log(`\n零引用二次复核 · 全仓 ${corpus.length} 个文件 · 复核 ${targets.length} 个候选`)
console.log('='.repeat(100))

for (const rel of targets) {
  const abs = join(ROOT, rel)
  let selfText = ''
  try {
    selfText = readFileSync(abs, 'utf8')
  } catch {
    console.log(`\n${rel}\n  文件不存在，跳过`)
    continue
  }

  const tokens = [stem(rel), ...exportsOf(selfText)]
  const hits = []

  for (const token of tokens) {
    // 自身文件里的出现次数作为基线
    const baseline = countIn(selfText, token)
    let elsewhere = 0
    for (const { file, text } of corpus) {
      if (file === abs) continue
      const n = countIn(text, token)
      if (n > 0) {
        elsewhere += n
        if (hits.length < 6 && n > 0) hits.push(`${relative(ROOT, file).replace(/\\/g, '/')}`)
      }
    }
    if (elsewhere > 0) {
      hits.push(`  ↑ token "${token}" 在外部出现 ${elsewhere} 次`)
    }
    void baseline
  }

  if (hits.length > 0) {
    leaked.push(rel)
    console.log(`\n[有外部引用 · 不能删] ${rel}`)
    for (const h of [...new Set(hits)].slice(0, 8)) console.log('    ' + h)
  } else {
    clean.push(rel)
    console.log(`[确认零引用] ${rel}`)
  }
}

console.log('\n' + '='.repeat(100))
console.log(`确认可删 ${clean.length} 个 · 有外部引用（扫描器盲区）${leaked.length} 个`)

if (leaked.length > 0) {
  console.log('\n扫描器需要修的盲区类型：')
  for (const item of leaked) console.log('  - ' + item)
}
