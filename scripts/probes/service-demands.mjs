// M3 口径修正（探针二）：已装插件 `inject` / `ctx.get` 要的服务，与 **宿主源码里真的 provide 的**那一面算差集。
//
// 为什么重写：旧版（`.wishful-claw/notes/probe-plugin-demands.mjs`，不入 git）把 24 个 provide 名
// 手抄成一个常量。抄一次就漂一次 —— 上一轮 `sidebarRight` / `sidebarRightTabs` / `shortcuts`
// 三个明明已经在 `sharedDshServices()` 里了，旧探针还说「缺」（T-478 的账就是这么造出来的）。
// 这一版四个来源全部从源码读：
//
//   1. `src/host/extensions/extension-service-stubs.ts` 的 `HOST_PROVIDED_SERVICES` 表；
//   2. `src/host/extensions/*.ts` 里所有 `ctx.provide('X', …)` / `.provide('X', …)` 调用；
//   3. `extension-vendor-services.ts` 的 vendor 三件套（`['credentials', services.credentials]`）；
//   4. `src/renderer/src/lib/plugins/dsh-client-runtime.ts` 的 `sharedDshServices()` 顶层键
//      （外加 `remote.<ns>` 通配 —— 挂载了哪个 ns 就算提供了哪个）。
//
// 用法：
//   node scripts/probes/service-demands.mjs
//   node scripts/probes/service-demands.mjs --ext-root <dir>
//   node scripts/probes/service-demands.mjs --all      # 连停用的插件一起算

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  if (i < 0) return fallback
  const next = argv[i + 1]
  return next === undefined || next.startsWith('--') ? true : next
}

const repoRoot = resolve(import.meta.dirname, '../..')
const extRoot = argOf('--ext-root', null) ?? join(homedir(), '.wishful-claw-dev', 'extensions')
const hostDir = join(repoRoot, 'src/host/extensions')
const clientRuntime = join(repoRoot, 'src/renderer/src/lib/plugins/dsh-client-runtime.ts')

/** 口径已定「不接」的（`backlog.md` §五）—— 单列，不混进缺口。 */
const KNOWN_UNSUPPORTED = new Set(['sessionQuery', 'sessionController'])

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

function hostProvided() {
  const out = new Set()
  const stubs = read(join(hostDir, 'extension-service-stubs.ts'))
  const table = stubs.match(/HOST_PROVIDED_SERVICES[^=]*=\s*\[([\s\S]*?)\]/)
  if (table) for (const m of table[1].matchAll(/'([\w.]+)'/g)) out.add(m[1])

  const vendor = read(join(hostDir, 'extension-vendor-services.ts'))
  for (const m of vendor.matchAll(/\[\s*'([\w.]+)'\s*,\s*services\./g)) out.add(m[1])

  for (const file of readdirSync(hostDir).filter((f) => f.endsWith('.ts'))) {
    const text = read(join(hostDir, file))
    for (const m of text.matchAll(/\.provide\(\s*'([\w.]+)'/g)) out.add(m[1])
  }
  return out
}

function clientProvided() {
  const text = read(clientRuntime)
  const body = text.match(/export function sharedDshServices\(\)[^{]*\{([\s\S]*?)\n\}/)
  const out = new Set()
  if (body) {
    for (const m of body[1].matchAll(/^\s{4}(\w+):/gm)) out.add(m[1])
    // 简写形式：`...(cond ? {} : { sessions })` —— 键没写冒号，上面那条抓不到。
    for (const m of body[1].matchAll(/\.\.\.[^\n]*\{\s*(\w+)\s*\}/g)) out.add(m[1])
  }
  // `remote.<ns>` 是通配：挂了任何 ns 就接受任何 `remote.xxx`。
  if (out.has('remote')) out.add('remote.*')
  return out
}

function enabledPluginIds() {
  const stateFile = join(resolve(extRoot, '..'), 'extensions.json')
  if (!existsSync(stateFile)) return null
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    const ids = new Set()
    for (const [id, entry] of Object.entries(raw)) {
      if (entry && typeof entry === 'object' && entry.enabled === true) ids.add(id)
    }
    return ids
  } catch {
    return null
  }
}

function walkJs(dir, out = [], depth = 0) {
  if (depth > 8) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === '.dsh-market') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walkJs(p, out, depth + 1)
    else if (/\.(m?js|cjs)$/.test(e.name)) out.push(p)
  }
  return out
}

const hostSide = hostProvided()
const clientSide = clientProvided()
const provided = new Set([...hostSide, ...clientSide])
const enabledIds = argOf('--all', null) === true ? null : enabledPluginIds()

const plugins = readdirSync(extRoot, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => e.name)
  .filter((name) => enabledIds === null || enabledIds.has(name))

const INJECT_RE = /inject\s*:\s*\[([^\]]*)\]/g
const GET_RE = /ctx\.get\(\s*['"]([\w.]+)['"]\s*\)/g
const NAME_RE = /['"]([\w.]+)['"]/g

const isProvided = (svc) => provided.has(svc) || (svc.startsWith('remote.') && provided.has('remote.*'))

const summary = new Map() // service -> Set(plugin)

console.log(`宿主 provide：host ${hostSide.size} 个 + client ${clientSide.size} 个（全部读自源码）`)
console.log(`  host: ${[...hostSide].sort().join(', ')}`)
console.log(`  client: ${[...clientSide].sort().join(', ')}`)
console.log(`\n已装插件（参与统计）：${plugins.length} 个${enabledIds === null ? '（--all）' : '，只算显式 enabled:true 的'}`)

for (const name of plugins) {
  const wants = new Set()
  for (const file of walkJs(join(extRoot, name))) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const m of text.matchAll(INJECT_RE)) {
      for (const n of m[1].matchAll(NAME_RE)) wants.add(n[1])
    }
    for (const m of text.matchAll(GET_RE)) wants.add(m[1])
  }
  if (wants.size === 0) {
    console.log(`\n${name}: 没扫到 inject / ctx.get`)
    continue
  }
  const missing = [...wants].filter((s) => !isProvided(s))
  const core = missing.filter((s) => !KNOWN_UNSUPPORTED.has(s))
  console.log(`\n${name}: 要 ${wants.size} 个，缺 ${missing.length} 个`)
  if (core.length) console.log(`  缺: ${core.join(', ')}`)
  const known = missing.filter((s) => KNOWN_UNSUPPORTED.has(s))
  if (known.length) console.log(`  口径不接: ${known.join(', ')}`)
  for (const s of missing) {
    if (!summary.has(s)) summary.set(s, new Set())
    summary.get(s).add(name)
  }
}

const rows = [...summary.entries()].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
console.log(`\n== 缺的服务 × 要它的已装插件（${rows.length} 个）==`)
for (const [svc, who] of rows) {
  const tag = KNOWN_UNSUPPORTED.has(svc) ? ' [口径不接]' : ''
  console.log(`${String(who.size).padStart(2)}  ${svc}${tag}  <- ${[...who].sort().join(',')}`)
}
if (rows.length === 0) console.log('  （没有）')
