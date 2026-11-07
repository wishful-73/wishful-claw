// 量具诊断：检查 import 解析器对真实入口文件到底解出多少依赖。
// 用法：node scripts/probes/dead-code-diag.mjs
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname, resolve, extname, basename } from 'node:path'

const ROOT = process.cwd()
const JS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']
const ALIASES = [
  ['@renderer/', join(ROOT, 'src/renderer/src')],
  ['@shared/', join(ROOT, 'src/shared')],
  ['@main/', join(ROOT, 'src/main')]
]

function stripComments(text) {
  const strings = []
  let masked = text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (m) => {
    strings.push(m)
    return `\u0000${strings.length - 1}\u0000`
  })
  masked = masked.replace(/\/\*[\s\S]*?\*\//g, '')
  masked = masked.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  masked = masked.replace(/\u0000(\d+)\u0000/g, (_, i) => strings[Number(i)])
  return masked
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

const target = process.argv[2] || 'src/renderer/src/main.tsx'
const abs = join(ROOT, target)
const raw = readFileSync(abs, 'utf8')
const text = stripComments(raw)

console.log(`文件：${target}`)
console.log(`原始 ${raw.split(/\r?\n/).length} 行，剥注释后 ${text.split(/\r?\n/).length} 行\n`)

// 列出所有 from '...' 形态
const specs = []
const all = /from\s*['"]([^'"]+)['"]/g
let m
while ((m = all.exec(text)) !== null) specs.push(m[1])

console.log(`from 说明符 ${specs.length} 个：`)
let ok = 0
let unresolved = 0
for (const s of specs) {
  const r = resolveSpec(abs, s)
  if (r) { ok++; console.log(`  OK    ${s}  →  ${r.replace(ROOT + '\\', '').replace(/\\/g, '/')}`) }
  else { unresolved++; console.log(`  裸包  ${s}`) }
}

console.log(`\n解析成功 ${ok} · 裸包 ${unresolved}`)
