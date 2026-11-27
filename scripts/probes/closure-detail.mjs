/*
 * 首屏静态闭包里的 chunk 明细 + 指定 chunk 的引用方（T-026 诊断用）。
 * 用法：node scripts/probes/closure-detail.mjs [要追踪的 chunk 前缀，如 katex]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'src/tauri/dist-renderer/assets'
const track = process.argv[2] ?? 'katex'
const files = readdirSync(dir).filter((f) => f.endsWith('.js'))
const entry = files
  .filter((f) => /^index-.*\.js$/.test(f))
  .sort((a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size)[0]

const STATIC_RE = /(?:from\s*|import\s+)["']\.\/([\w.@-]+\.js)["']/g
const seen = new Set()
const queue = [entry]
while (queue.length) {
  const n = queue.pop()
  if (seen.has(n)) continue
  seen.add(n)
  const code = readFileSync(join(dir, n), 'utf8')
  let m
  STATIC_RE.lastIndex = 0
  while ((m = STATIC_RE.exec(code))) {
    if (code.slice(m.index, m.index + 7) === 'import(') continue
    if (!seen.has(m[1]) && files.includes(m[1])) queue.push(m[1])
  }
}

console.log('静态闭包：')
for (const f of seen) {
  console.log(`  ${(statSync(join(dir, f)).size / 1024).toFixed(0).padStart(6)} kB  ${f}`)
}

if (track) {
  console.log(`\n引用 ${track}* 的 chunk：`)
  for (const f of files) {
    const code = readFileSync(join(dir, f), 'utf8')
    let idx = -1
    while ((idx = code.indexOf(track, idx + 1)) >= 0) {
      const ctx = code.slice(Math.max(0, idx - 45), idx + track.length + 20)
      const dynamic = /import\s*\([^)]*$/.test(ctx)
      console.log(`  ${f}  ${dynamic ? '动态' : '静态'}  …${ctx.replace(/\n/g, ' ')}…`)
      break
    }
  }
}
