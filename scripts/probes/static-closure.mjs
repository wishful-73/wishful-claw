/*
 * 首屏「静态闭包」量化（T-026 判据）。
 *
 * 为什么看 chunk 体积不够 —— 入口 chunk 5.37 MB 里很多模块是**别的 chunk 借过去的**
 * （Rollup 把「既被静态引用、又被动态引用」的模块提到独立 chunk，再由入口静态 import）。
 * 于是「改一行 import 语句，入口 chunk 字节数一点没变」，但启动时要下载/解析的东西少了一坨。
 * 真正的口径是：从入口出发，沿**静态** import 走到的所有 chunk 的总字节。
 *
 * 用法：node scripts/probes/static-closure.mjs [distDir]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2] ?? 'src/tauri/dist-renderer/assets'
const files = readdirSync(dir).filter((f) => f.endsWith('.js'))

// 入口：vite 生成的 index.html 里引用那个；这里按「最大的 index-*.js」取（本项目入口就叫 index）
const entry = files
  .filter((f) => /^index-.*\.js$/.test(f))
  .sort((a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size)[0]
if (!entry) {
  console.error('找不到入口 chunk（index-*.js）')
  process.exit(1)
}

const seen = new Set()
const dynamicSeen = new Set()
const queue = [entry]

// 静态：`from"./x.js"`（含 `import{a}from` / `export{x}from`）、`import"./x.js"`（副作用）
const STATIC_RE = /(?:from\s*|import\s+)["']\.\/([\w.@-]+\.js)["']/g
// 动态：`import("./x.js")` —— 这些**不算**首屏，只统计数量
const DYNAMIC_RE = /import\s*\(\s*["']\.\/([\w.@-]+\.js)["']/g

while (queue.length) {
  const name = queue.pop()
  if (seen.has(name)) continue
  seen.add(name)
  const code = readFileSync(join(dir, name), 'utf8')

  let m
  DYNAMIC_RE.lastIndex = 0
  while ((m = DYNAMIC_RE.exec(code))) dynamicSeen.add(m[1])

  STATIC_RE.lastIndex = 0
  while ((m = STATIC_RE.exec(code))) {
    const target = m[1]
    // `import"./x.js"` 与 `import("./x.js")` 都命中 STATIC_RE（后者多一个括号），
    // 括号后面的那个是动态的，上面已经单独收集过，这里跳过。
    if (code.slice(m.index, m.index + 7) === 'import(') continue
    if (!seen.has(target) && files.includes(target)) queue.push(target)
  }
}

let total = 0
for (const f of seen) total += statSync(join(dir, f)).size

console.log(`入口        ${entry}  ${(statSync(join(dir, entry)).size / 1024).toFixed(1)} kB`)
console.log(`静态 chunk  ${seen.size} 个（动态可达 ${dynamicSeen.size} 个不在首屏）`)
console.log(`静态闭包合计 ${(total / 1048576).toFixed(3)} MB`)
