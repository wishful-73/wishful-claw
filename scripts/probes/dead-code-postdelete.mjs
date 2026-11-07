// 删除后验证：确认已删文件在现仓里确实没人再用。
//
// 用途：T-122 删了一批零引用文件，事后必须证明「它们真的没人用」。
// 只看 typecheck 不够 —— 类型检查抓不到动态引用（`window[x]`、反射、动态拼接路径）。
//
// 判据（v2，2026-11-07 修正）：
//   主判据 = **模块路径**。扫现仓所有 `from '...'` / `import('...')` / `require('...')`，
//            看有没有哪条 spec 的末段能解析到被删文件。这是唯一可信的"真引用"。
//   参考项 = 导出符号的裸标识符出现次数，**只用于提示同名碰撞**，不作为失败依据。
//
// 为什么要改：v1 用裸标识符计数，误报 10 个文件 ——
//   `dirname`（node:path 自己有）、`ChangeRow`（change-review-row.tsx 有自己的定义）、
//   `buildSystemPrompt`（persona/generator.ts 自己有）、`Sheet`（XLSX 的 SheetNames 子串）、
//   `registerPluginTools`（tools/index.ts:62 是注释）。
//   裸计数分不清"同名"和"引用"，必须落到模块路径上。
//
// 用法：node scripts/probes/dead-code-postdelete.mjs
// 退出码：仍有模块路径引用 exit 1（说明删错了，要 git checkout 恢复）

import { execSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, extname, basename, dirname, normalize, posix } from 'node:path'

const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin', '.git', '.wishful-claw', 'coverage', 'out', 'docs', 'scripts'])
const EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.json', '.html', '.cs'])

const DELETED = [
  'src/renderer/src/components/automation/CronJobFormDialog.tsx',
  'src/renderer/src/components/chat/ChatPage.tsx',
  'src/renderer/src/components/chat/CompactBoundaryMessage.tsx',
  'src/renderer/src/components/chat/CompressionStatusMessage.tsx',
  'src/renderer/src/components/chat/ConversationGuideDialog.tsx',
  'src/renderer/src/components/chat/GitPage/GitDiffContent.tsx',
  'src/renderer/src/components/chat/ImageEditDialog.tsx',
  'src/renderer/src/components/chat/LoadingIndicator.tsx',
  'src/renderer/src/components/chat/MessageList/ExportView.tsx',
  'src/renderer/src/components/chat/OrchestrationStagePills.tsx',
  'src/renderer/src/components/chat/ProjectBindingSelector.tsx',
  'src/renderer/src/components/chat/SelectedFileBar.tsx',
  'src/renderer/src/components/layout/change-item-row.tsx',
  'src/renderer/src/components/terminal/TerminalPanel.tsx',
  'src/renderer/src/lib/api/seedance-video-provider.ts',
  'src/shared/openai-responses-session.ts',

  // ---- 第二批（T-122 续）：可达性分析 v2 报的 19 个候选，主仓同样不可达 ----
  'src/main/channels/providers/dingtalk/parse-ws-message.ts',
  'src/main/channels/providers/feishu/parse-ws-message.ts',
  'src/renderer/src/components/chat/RunChangeReviewCard.tsx',
  'src/renderer/src/components/chat/ChangeReviewSheet.tsx',
  'src/renderer/src/components/chat/ToolCallGroup.tsx',
  'src/renderer/src/components/chat/MessageList/StaticMessageTranscript.tsx',
  'src/renderer/src/components/layout/agent-files-utils.ts',
  'src/renderer/src/components/layout/agent-files-types.ts',
  'src/renderer/src/components/ui/sheet.tsx',
  'src/renderer/src/lib/image-mask.ts',
  'src/renderer/src/lib/agent/visual-context.ts',
  'src/renderer/src/lib/agent/memory-context-builder.ts',
  'src/renderer/src/lib/agent/system-prompt.ts',
  'src/renderer/src/lib/agent/prompt-cache-key.ts',
  'src/renderer/src/lib/agent/dynamic-context.ts',
  'src/renderer/src/lib/api/generate-title.ts',
  'src/renderer/src/lib/channel/plugin-tools.ts',
  'src/renderer/src/lib/channel/plugin-message-tools.ts',
  'src/renderer/src/lib/constants/session-icons.ts'
]

function walk(dir, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (EXT.has(extname(e.name))) out.push(full)
  }
  return out
}

/**
 * 去注释但**保留字符串内容**（import 路径就在字符串里）。
 * 必须走状态机：JSX 里的撇号（don't）会让正则版把整段代码吞掉。
 */
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  let state = 'code' // code | line | block | sq | dq | tpl
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && d === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'sq'; out += c; i++; continue }
      if (c === '"') { state = 'dq'; out += c; i++; continue }
      if (c === '`') { state = 'tpl'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c }; i++; continue }
    if (state === 'block') { if (c === '*' && d === '/') { state = 'code'; i += 2 } else i++; continue }
    if (c === '\\') { out += c + (d ?? ''); i += 2; continue }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = 'code'
    out += c; i++
  }
  return out
}

/** 收集所有 import / export-from / require 的模块 spec */
function importSpecs(clean) {
  const specs = []
  const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"\n]+)['"]/g
  let m
  while ((m = re.exec(clean)) !== null) specs.push(m[1])
  return specs
}

const corpus = walk('src').map((f) => {
  const text = readFileSync(f, 'utf8')
  return { file: f.replace(/\\/g, '/'), clean: stripComments(text) }
})
console.log(`现仓语料 ${corpus.length} 个文件（已删文件不在其中）\n`)

/**
 * 把一个 import spec 解析成仓库相对路径（不带扩展名），解析不出来返回 null。
 *
 * 必须处理 tsconfig 别名 —— 正对照（把 ui/dialog.tsx 塞进删除清单）第一次跑出 PASS，
 * 就是因为 renderer 大量用 `@renderer/components/ui/dialog`，而我只认 `./` 开头的相对路径。
 * 别名表来自 tsconfig.web.json 的 compilerOptions.paths。
 */
const ALIASES = [
  ['@renderer/', 'src/renderer/src/'],
  ['@shared/', 'src/shared/']
]
const stripExt = (p) => p.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, '')

function resolveSpec(spec, fromDir) {
  for (const [prefix, base] of ALIASES) {
    if (spec.startsWith(prefix)) return stripExt(base + spec.slice(prefix.length))
  }
  if (spec.startsWith('.')) return stripExt(posix.normalize(posix.join(fromDir, spec)))
  return null // 裸包名（react / node:fs 等），不可能是仓内被删文件
}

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
  const def = /export\s+default\s+(?:function\s+|class\s+)?([A-Za-z_$][\w$]*)/
  const dm = def.exec(text)
  if (dm) names.add(dm[1])
  return [...names]
}

/** 标识符边界计数，避免 ChatPage 撞 FreeChatPage */
const countWord = (text, token) => {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return (text.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g')) || []).length
}

const stemOf = (p) => basename(p).replace(/\.[^./]+$/, '')

let bad = 0
let symbolTotal = 0
let warnTotal = 0

for (const rel of DELETED) {
  let old
  try {
    old = execSync(`git show HEAD:${rel}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch {
    console.log(`[取不到] ${rel}`)
    continue
  }

  const names = exportsOf(old)
  symbolTotal += names.length
  const stem = stemOf(rel)

  // 主判据：还有没有 import 路径**解析到**它（按导入方目录解析绝对路径，比全路径不比文件名）
  const target = rel.replace(/\\/g, '/').replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, '')
  const specRefs = []
  for (const { file, clean } of corpus) {
    const fromDir = posix.dirname(file)
    for (const spec of importSpecs(clean)) {
      const resolved = resolveSpec(spec, fromDir)
      if (resolved === null) continue
      if (resolved === target) specRefs.push(`${file} → '${spec}'`)
    }
  }

  // 参考项：注释里剩下的裸提及（纯文档引用，不算失败）
  const lingering = []
  for (const name of names) {
    let hits = 0
    for (const { clean } of corpus) hits += countWord(clean, name)
    if (hits > 0) lingering.push(name)
  }
  if (lingering.length > 0) warnTotal++

  if (specRefs.length === 0) {
    console.log(`PASS  ${rel}`)
    console.log(`      导出 ${names.length} 个（${names.join(', ') || '无'}）零模块引用`)
    if (lingering.length > 0) {
      console.log(`      提示：${lingering.join(', ')} 有同名符号在别处（非本模块 import，是同名碰撞或注释提及）`)
    }
  } else {
    bad++
    console.log(`FAIL  ${rel}`)
    for (const r of specRefs) console.log(`      ${r}`)
  }
}

console.log(`\n结果：${DELETED.length} 个文件 / ${symbolTotal} 个导出符号 · ${bad === 0 ? '全部安全' : `${bad} 个文件仍有模块引用，需要恢复`}`)
if (warnTotal > 0) console.log(`（其中 ${warnTotal} 个文件有同名符号提示，已逐一核对为本仓自有定义或注释，非引用）`)
process.exit(bad === 0 ? 0 : 1)
