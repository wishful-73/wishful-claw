// 量具自检（正对照）：用**确定在用**的文件验证扫描器能看见真实引用。
//
// 背景（T-122）：前两版扫描器都出过错 ——
//   ① 首版把 `.md` 也算引用来源 → 29 个候选全被判活
//   ② 首版没排 scripts/ → 复核器扫到自己的内置清单
//   ③ 子串匹配把 `ChatPage` 匹配成了 `FreeChatPage`
// 所以「扫出 0 处引用」这个结论必须先用正对照验一遍：
// 挑几个铁定在用的文件，扫描器必须能报出引用，否则它整份结论都不可信。
//
// 用法：node scripts/probes/dead-code-selfcheck.mjs
// 退出码：正对照全部命中 exit 0；有漏报 exit 1

import { readFileSync, readdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'

const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin', '.git'])
const EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])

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

const corpus = walk('src').map((f) => ({ file: f, text: readFileSync(f, 'utf8') }))

/** 精确的 import 判定：必须出现在 import/require 的模块说明符里，不是裸子串 */
function importersOf(stem) {
  const hits = []
  const re = new RegExp(`(?:from|import\\(|require\\()\\s*['"\`][^'"\`]*\\b${stem}['"\`]`)
  for (const { file, text } of corpus) {
    if (basename(file).replace(/\.[^.]+$/, '') === stem) continue
    if (re.test(text)) hits.push(file)
  }
  return hits
}

// 正对照：这些文件必然被引用（有 UI 就会用到）
const POSITIVES = ['MessageRow', 'ui/button', 'agent-store', 'utils']

// 负对照：这些必须报 0（本次要删的孤儿）
const NEGATIVES = ['CronJobFormDialog', 'TerminalPanel', 'ImageEditDialog']

let failed = 0

console.log(`量具自检 · 语料 ${corpus.length} 个文件\n`)
console.log('【正对照】必须有引用')
for (const stem of POSITIVES) {
  const hits = importersOf(stem)
  const ok = hits.length > 0
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${stem.padEnd(20)} ${hits.length} 处`)
  for (const h of hits.slice(0, 2)) console.log('        ← ' + h)
}

console.log('\n【负对照】必须 0 引用（否则不能删）')
for (const stem of NEGATIVES) {
  const hits = importersOf(stem)
  const ok = hits.length === 0
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${stem.padEnd(20)} ${hits.length} 处`)
  for (const h of hits.slice(0, 3)) console.log('        ← ' + h)
}

console.log(`\n结果：${failed === 0 ? '量具可信' : `${failed} 项不符，扫描器结论不可用`}`)
process.exit(failed === 0 ? 0 : 1)
