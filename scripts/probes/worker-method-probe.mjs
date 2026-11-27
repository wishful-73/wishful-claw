// 探路：渲染层 workerRequest 字面量 vs worker 侧 Register("x") 方法名的交集规模。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'bin', 'obj', 'target', '.git'])

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) walk(p, out)
    } else out.push(p)
  }
  return out
}

const callNames = new Map()
for (const f of walk(join(ROOT, 'src/renderer/src'))) {
  if (!/\.(ts|tsx)$/.test(f)) continue
  const text = readFileSync(f, 'utf8')
  for (const m of text.matchAll(/workerRequest(?:WithId)?\(\s*'([^']+)'/g)) {
    if (!callNames.has(m[1])) callNames.set(m[1], 0)
    callNames.set(m[1], callNames.get(m[1]) + 1)
  }
}

const registered = new Set()
for (const f of walk(join(ROOT, 'src/runtime'))) {
  if (!f.endsWith('.cs')) continue
  const text = readFileSync(f, 'utf8')
  for (const m of text.matchAll(/Register(?:Async)?\(\s*"([^"]+)"/g)) registered.add(m[1])
  for (const m of text.matchAll(/"([a-z][a-z0-9]*\/[a-z0-9\-/]+)"\s*,/g)) registered.add(m[1])
}

console.log(`渲染层 workerRequest 字面量：${callNames.size} 个不同方法名`)
console.log(`worker 侧 Register(...) 登记：${registered.size} 个`)
const missing = [...callNames.keys()].filter((n) => !registered.has(n)).sort()
console.log(`\n渲染层直呼、worker 侧找不到：${missing.length}`)
for (const n of missing) console.log(`  ? ${n}`)
