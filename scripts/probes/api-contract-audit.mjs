// window.api 契约三方对照：d.ts 声明 vs 运行时实有 vs 渲染层调用方。
// 用法: node scripts/probes/api-contract-audit.mjs [port]
//
// 为什么要有这个：T-209 发现 `window-api.d.ts` 把七个 `teamRuntime*` 方法**声明成存在**，
// 运行时却全是 undefined。TypeScript 因此全绿，问题只在用户撞上时炸。
// 这类「声明在、运行时没有」的缺口靠 tsc 查不出来，只能拿运行时真值去对。
//
// 四象限判据：
//   🔴 声明有 + 运行时无 + **有调用方**   → 一定会崩，最优先修
//   ⚠️ 声明有 + 运行时无 + 无调用方       → 死声明，删掉或补实现
//   ℹ️ 声明无 + 运行时有                 → 能用但 TS 不认识，补声明
//   ✅ 两边都有                          → 正常

import fs from 'node:fs'
import path from 'node:path'

const PORT = process.argv[2] || '9334'
const REPO = path.resolve(import.meta.dirname, '..', '..')
const DTS = path.join(REPO, 'src/renderer/src/window-api.d.ts')
const RENDERER = path.join(REPO, 'src/renderer/src')

/**
 * 已知的红色项：已经在需求单里登记、等决策的缺口。
 *
 * 为什么要有这个名单：这些缺口短期内不会修（T-209 等产品定），
 * 如果量具每次都 exit 1，就变成「永远红」—— 永远红等于没红，没人会再看。
 * 名单里的项照样打印，但不算本次不通过；**名单外新冒出来的才 exit 1**。
 * 修好了就从这里删掉。
 */
const KNOWN_RED = new Map([
  ['teamRuntimeCreate', 'T-209'],
  ['teamRuntimeDelete', 'T-209'],
  ['teamRuntimeAppendMessage', 'T-209'],
  ['teamRuntimeGetSnapshot', 'T-209'],
  ['teamRuntimeUpdateMember', 'T-209'],
  ['teamRuntimeUpdateManifest', 'T-209'],
  ['teamRuntimeConsumeMessages', 'T-209']
])

/** 从 d.ts 里抠出 `api: { ... }` 的一级属性名。按大括号深度走，不靠行号。 */
function declaredApiKeys() {
  const text = fs.readFileSync(DTS, 'utf8')
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s{4}api:\s*\{/.test(l))
  if (start < 0) throw new Error('window-api.d.ts 里找不到 `    api: {`')
  const keys = []
  let depth = 0
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    // 深度 1 = api 块内部的一级属性（缩进 6 空格）
    if (depth === 1) {
      const m = /^ {6}([A-Za-z_$][\w$]*)\??\s*:/.exec(line)
      if (m) keys.push(m[1])
    }
    for (const ch of line) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (depth === 0 && i > start) break
  }
  return keys
}

/** 渲染层里 `window.api.<name>` 的调用点（文件:行）。 */
function callSites() {
  const map = new Map()
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (!/\.(ts|tsx)$/.test(e.name) || e.name.endsWith('.d.ts')) continue
      const src = fs.readFileSync(p, 'utf8')
      const re = /window\.api\.([A-Za-z_$][\w$]*)/g
      let m
      while ((m = re.exec(src))) {
        const before = src.slice(0, m.index)
        const line = before.split('\n').length
        if (!map.has(m[1])) map.set(m[1], [])
        map.get(m[1]).push(`${path.relative(REPO, p).replace(/\\/g, '/')}:${line}`)
      }
    }
  }
  walk(RENDERER)
  return map
}

async function runtimeApi() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  // dev 壳的主页面跑在 vite（5273），打包版没有 vite —— 优先认 5273，认不到就取第一个 page。
  const page =
    list.find((t) => t.type === 'page' && t.url.includes('5273')) || list.find((t) => t.type === 'page')
  if (!page) throw new Error(`CDP ${PORT} 上没有 page 目标 —— 壳起了吗？`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  const evaluate = (expression) =>
    new Promise((res, rej) => {
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data)
        if (m.result?.exceptionDetails) return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)))
        res(m.result?.result?.value)
      }
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
    })
  const raw = await evaluate(
    `JSON.stringify(Object.fromEntries(Object.keys(window.api || {}).map(k => [k, typeof window.api[k]])))`
  )
  ws.close()
  return JSON.parse(raw)
}

const declared = declaredApiKeys()
const callers = callSites()
const actual = await runtimeApi()

const pad = (s, n) => s + ' '.repeat(Math.max(0, n - s.length))

const red = []
const warn = []
const undeclared = []
const ok = []

for (const k of declared) {
  const has = k in actual
  const sites = callers.get(k) || []
  if (has) ok.push([k, actual[k], sites.length])
  else if (sites.length) red.push([k, sites])
  else warn.push([k])
}
for (const k of Object.keys(actual)) {
  if (!declared.includes(k)) undeclared.push([k, actual[k], (callers.get(k) || []).length])
}

console.log(`== window.api 契约对照（CDP ${PORT}）==\n`)
console.log(`d.ts 声明   ${declared.length} 个`)
console.log(`运行时实有  ${Object.keys(actual).length} 个\n`)

console.log(`✅ 两边都有：${ok.length}`)
for (const [k, t, n] of ok) console.log(`   ${pad(k, 24)} ${pad(t, 10)} 调用点 ${n}`)

if (red.length) {
  console.log(`\n🔴 声明有 / 运行时无 / 有调用方：${red.length} —— 一定会崩`)
  for (const [k, sites] of red) {
    const known = KNOWN_RED.get(k)
    console.log(`   ${k}${known ? `   [已知 ${known}]` : '   ← 新增，未登记'}`)
    for (const s of sites.slice(0, 4)) console.log(`      ${s}`)
    if (sites.length > 4) console.log(`      …还有 ${sites.length - 4} 处`)
  }
} else {
  console.log('\n🔴 声明有 / 运行时无 / 有调用方：0')
}

if (warn.length) {
  console.log(`\n⚠️ 死声明（声明有 / 运行时无 / 无调用方）：${warn.length}`)
  console.log('   ' + warn.map(([k]) => k).join(', '))
}

if (undeclared.length) {
  console.log(`\nℹ️ 未声明（运行时有 / d.ts 没写）：${undeclared.length}`)
  for (const [k, t, n] of undeclared) console.log(`   ${pad(k, 24)} ${pad(t, 10)} 调用点 ${n}`)
} else {
  console.log('\nℹ️ 未声明：0')
}

// 只有「未登记新增」的红色项才算不通过 —— 已知项已在需求单里挂着，不重复报警。
const newRed = red.filter(([k]) => !KNOWN_RED.has(k))
const staleKnown = [...KNOWN_RED.keys()].filter((k) => !red.some(([r]) => r === k))

if (staleKnown.length) {
  console.log(`\n🧹 例外名单里这些已经不红了（已修或已删），从 KNOWN_RED 里移除：`)
  console.log('   ' + staleKnown.join(', '))
}

console.log(
  newRed.length
    ? `\n✗ 未登记的新增缺口 ${newRed.length} 个`
    : '\n✓ 没有未登记的新增缺口'
)
process.exit(newRed.length > 0 ? 1 : 0)
