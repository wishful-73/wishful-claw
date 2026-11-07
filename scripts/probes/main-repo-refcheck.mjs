// 核对「这些文件在主仓里是不是也零引用」。
// 目的：区分两种情况 ——
//   ① 主仓也在用 → 本仓没移植 → 是**移植缺口**，不能当死代码删
//   ② 主仓也不用   → 两边都是孤儿 → 可以删
// 用法：node scripts/probes/main-repo-refcheck.mjs
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname, resolve, extname, basename } from 'node:path'

const MAIN = 'D:/claw/wishful-claw'
const HERE = 'D:/claw/wishful-work'

const TARGETS = [
  'src/renderer/src/components/automation/CronJobFormDialog.tsx',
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
  'src/shared/openai-responses-session.ts'
]

const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin', '.git'])
const EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.json', '.html'])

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

const corpus = walk(join(MAIN, 'src')).map((f) => ({ file: f, text: readFileSync(f, 'utf8') }))
console.log(`主仓 src 下 ${corpus.length} 个文件参与核对\n`)

const stemOf = (p) => basename(p).replace(/\.[^.]+$/, '')

// 从 import 语句里精确判断，避免「ChatPage 匹配到 FreeChatPage」这类子串假命中
function importersOf(targetPath) {
  const stem = stemOf(targetPath)
  const hits = []
  const re = new RegExp(`(?:from|import\\(|require\\()\\s*['"\`][^'"\`]*/${stem}['"\`]`)
  const bare = new RegExp(`(?:from|import\\(|require\\()\\s*['"\`]\\.{1,2}/[^'"\`]*\\b${stem}['"\`]`)
  for (const { file, text } of corpus) {
    if (basename(file) === basename(targetPath)) continue
    if (re.test(text) || bare.test(text)) hits.push(file.replace(MAIN + '/', '').replace(/\\/g, '/'))
  }
  return hits
}

for (const rel of TARGETS) {
  const inMain = existsSync(join(MAIN, rel))
  const inHere = existsSync(join(HERE, rel))
  const importers = inMain ? importersOf(rel) : []
  const verdict = !inMain ? '主仓无此文件' : importers.length > 0 ? '主仓在用 ← 移植缺口' : '主仓也不用 ← 可删'
  console.log(`${verdict.padEnd(22)} ${rel}`)
  console.log(`  本仓:${inHere ? '有' : '无'}  主仓:${inMain ? '有' : '无'}  主仓引用 ${importers.length} 处`)
  for (const i of importers.slice(0, 4)) console.log('      ← ' + i)
}
