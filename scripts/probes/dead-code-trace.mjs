// 追一条引用链，定位可达性分析断在哪一跳。
// 用法：node scripts/probes/dead-code-trace.mjs <文件相对路径>
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative, dirname, resolve, extname, basename } from 'node:path'

const ROOT = process.cwd()
const JS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']
const ALIASES = [
  ['@renderer/', join(ROOT, 'src/renderer/src')],
  ['@shared/', join(ROOT, 'src/shared')],
  ['@main/', join(ROOT, 'src/main')]
]
const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'build', 'target', 'obj', 'bin', '.git', '.wishful-claw', 'coverage', 'out'])

function walk(dir, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (JS_EXT.includes(extname(e.name))) out.push(full)
  }
  return out
}

// 状态机剥注释 —— 不再用正则掩码字符串（JSX 里的撇号会把整段代码吞掉）
function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  let state = 'code' // code | line | block | squote | dquote | template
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
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c }
      i++; continue
    }
    if (state === 'block') {
      if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c
      i++; continue
    }
    // 字符串内：保留内容，处理转义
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
    /(?:^|[^.\w$])(?:import|export)\b[\s\S]{0,400}?\bfrom\s*['"]([^'"]+)['"]/gm,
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

const target = join(ROOT, process.argv[2] || 'src/renderer/src/components/taskboard/TaskBoardPage.tsx')
const all = walk(join(ROOT, 'src'))
const rel = (f) => relative(ROOT, f).replace(/\\/g, '/')

console.log(`目标：${rel(target)}`)
console.log(`文件存在：${existsSync(target)}`)

// 谁 import 它（反向，逐个文件真解一遍）
console.log('\n【直接 importer】')
let found = 0
for (const f of all) {
  const targets = importsOf(f)
  if ([...targets].includes(target)) {
    found++
    console.log(`  ${rel(f)}`)
  }
}
if (found === 0) console.log('  （无）')

// 目标自己 import 谁
console.log(`\n【它 import 的】共 ${importsOf(target).size} 个`)
for (const t of [...importsOf(target)].slice(0, 10)) console.log(`  ${rel(t)}`)
