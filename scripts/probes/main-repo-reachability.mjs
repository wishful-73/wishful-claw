// 核对可达性分析报出的候选：在主仓里是否可达。
// 用途：区分「主仓也在用 → 本仓没接线，是移植缺口，不能删」和「主仓也不用 → 可删」。
//
// 用法：node scripts/probes/main-repo-reachability.mjs
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname, resolve, extname, basename } from 'node:path'

const MAIN = 'D:/claw/wishful-claw'
const CANDIDATES = [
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

const JS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']
const ALIASES = [
  ['@renderer/', join(MAIN, 'src/renderer/src')],
  ['@shared/', join(MAIN, 'src/shared')],
  ['@main/', join(MAIN, 'src/main')]
]
const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin', '.git'])

function walk(dir, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  let state = 'code'
  while (i < n) {
    const c = text[i]
    const c2 = text[i + 1]
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && c2 === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'squote'; out += c; i++; continue }
      if (c === '"') { state = 'dquote'; out += c; i++; continue }
      if (c === '`') { state = 'template'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c } i++; continue }
    if (state === 'block') { if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue } if (c === '\n') out += c; i++; continue }
    if (c === '\\') { out += c + (c2 ?? ''); i += 2; continue }
    if (state === 'squote' && c === "'") { state = 'code'; out += c; i++; continue }
    if (state === 'dquote' && c === '"') { state = 'code'; out += c; i++; continue }
    if (state === 'template' && c === '`') { state = 'code'; out += c; i++; continue }
    out += c; i++; continue
  }
  return out
}

function resolveSpec(fromFile, spec) {
  let base
  if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec)
  else {
    const hit = ALIASES.find(([p]) => spec.startsWith(p))
    if (!hit) return null
    base = join(hit[1], spec.slice(hit[0].length))
  }
  const tries = [base, ...JS_EXT.map((e) => base + e), ...JS_EXT.map((e) => join(base, 'index' + e))]
  for (const t of tries) if (existsSync(t) && statSync(t).isFile()) return t
  return null
}

function importsOf(file) {
  const text = stripComments(readFileSync(file, 'utf8'))
  const out = new Set()
  const patterns = [
    /(?:^|[^.\w$])(?:import|export)\s+(?:type\s+)?[\w$*{},\s]*?\bfrom\s*['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  ]
  for (const re of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      const r = resolveSpec(file, m[1])
      if (r && r !== file) out.add(r)
    }
  }
  return out
}

// 建全量图 + 从主仓入口 BFS
// 注意：walk 返回所有文件（含 .html），但**图只建在 JS/TS 上**。
// 上一版把 walk 限成 JS_EXT，结果「HTML 入口」那段循环永远匹配不到 .html，
// 根只剩 10 个、可达 208/1033 —— 整个主仓大半被判成不可达。
const allFiles = walk(join(MAIN, 'src'))
const jsFiles = allFiles.filter((f) => JS_EXT.includes(extname(f)))
const graph = new Map()
for (const f of jsFiles) graph.set(f, importsOf(f))

const roots = new Set()
for (const f of jsFiles) {
  const rel = f.replace(/\\/g, '/').replace(MAIN + '/', '')
  const name = basename(f)
  if (rel === 'src/main/index.ts' || rel === 'src/preload/index.ts') { roots.add(f); continue }
  if (/\.(config|d)\.(ts|mts|cts)$/.test(name)) { roots.add(f); continue }
  if (rel.startsWith('tests/') || rel.startsWith('scripts/')) { roots.add(f); continue }
}
// HTML 入口
for (const f of allFiles) {
  if (extname(f) !== '.html') continue
  const html = readFileSync(f, 'utf8')
  const re = /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi
  let m
  while ((m = re.exec(html)) !== null) {
    const src = m[1]
    const cands = [
      join(dirname(f), src),
      join(dirname(f), src.replace(/^\//, '')),
      join(MAIN, 'src/renderer', src.replace(/^\//, ''))
    ]
    for (const cand of cands) {
      if (existsSync(cand) && statSync(cand).isFile()) { roots.add(cand); break }
    }
  }
}
const others = allFiles.length - jsFiles.length

const reached = new Set(roots)
const queue = [...roots]
while (queue.length > 0) {
  const cur = queue.shift()
  for (const next of graph.get(cur) || []) if (!reached.has(next)) { reached.add(next); queue.push(next) }
}

console.log(`主仓：${jsFiles.length} 个 JS/TS，根 ${roots.size}，可达 ${reached.size}\n`)
console.log('候选文件在主仓的可达性：\n')

for (const rel of CANDIDATES) {
  const abs = join(MAIN, rel)
  const exists = existsSync(abs)
  if (!exists) {
    console.log(`  主仓无此文件            ${rel}`)
    continue
  }
  const reachable = reached.has(abs)
  const importers = jsFiles.filter((f) => graph.get(f)?.has(abs)).map((f) => f.replace(/\\/g, '/').replace(MAIN + '/', ''))
  const verdict = reachable ? '主仓可达 ← 移植缺口' : '主仓也不可达 ← 可删'
  console.log(`  ${verdict.padEnd(24)} ${rel}`)
  if (importers.length > 0) console.log(`        主仓 importer: ${importers.slice(0, 3).join(', ')}`)
}
void others
