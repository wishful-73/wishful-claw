// 判定「未登记 channel」里哪些真的有 UI 调用方，并把调用类型分清楚。
//
// ## 为什么要有这个脚本（T-233）
//
// `bridge.rs` 对没在 `handle_ipc` 登记的通道会兜底猜方法名转发给 worker，
// 猜错就刷 WARN + INFO。一次「遍历 channels.ts 全表去 invoke」的探针
// 能把这批全刷出来 —— 2026-11-10 实测一次 105 条，真问题被彻底淹没。
//
// 根因是探针把**三类语义完全不同的通道**当一类打：
//   invoke → 渲染层主动请求壳干活（该验）
//   event  → 壳/worker 主动推给渲染层（渲染层只 on，不该 invoke）
//   send   → 单向通知，不等回值（不该按 invoke 验）
//
// 这个脚本按名单分流，并反查真实业务调用方。
//
// ## 判据（别再把名单文件当调用方）
//
// `messagepack-channel-routing.ts` 只是「哪些通道走二进制」的白名单，
// **不是调用点**。第一版把它算成调用方，导致 101 条「有调用方」的假结论。
//
// 跑法：node scripts/probes/unregistered-audit.mjs
// 产出：.wishful-claw/notes/unregistered-audit.json

import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const CHANNELS = path.join(ROOT, 'src/renderer/src/lib/ipc/channels.ts')
const ROUTING = path.join(ROOT, 'src/renderer/src/lib/ipc/messagepack-channel-routing.ts')

// ── 1. 通道声明 ───────────────────────────────────────────────
const src = fs.readFileSync(CHANNELS, 'utf8')
const literals = new Map()
for (const line of src.split(/\r?\n/)) {
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
  const m = line.match(/^\s*([A-Z0-9_]+)\s*:\s*'([^']+)'/)
  if (m) literals.set(m[1], m[2])
}

// ── 2. 三张名单 ───────────────────────────────────────────────
// 直接解析 routing.ts 里的三个 Set 字面量。不 import：那是 TS + 别名路径，
// 在 node 里跑不起来；正则抓字符串足够，而且文件格式稳定。
const routing = fs.readFileSync(ROUTING, 'utf8')

function extractSet(name) {
  const start = routing.indexOf(`const ${name} = new Set<string>([`)
  if (start < 0) return new Set()
  // 找到与之配对的 `])`：从 start 起数括号
  let i = routing.indexOf('[', start)
  let depth = 0
  let end = -1
  for (; i < routing.length; i++) {
    const ch = routing[i]
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = routing.slice(start, end < 0 ? routing.length : end)
  const out = new Set()
  for (const m of body.matchAll(/'([^']+)'/g)) out.add(m[1])
  return out
}

const invokeSet = extractSet('MESSAGEPACK_INVOKE_CHANNELS')
const sendSet = extractSet('MESSAGEPACK_SEND_CHANNELS')
const eventSet = extractSet('MESSAGEPACK_EVENT_CHANNELS')

console.log(`channels.ts 声明 ${literals.size} 条`)
console.log(`名单：invoke ${invokeSet.size} / send ${sendSet.size} / event ${eventSet.size}`)

// ── 3. 反查真实调用方 ─────────────────────────────────────────
const SCAN_DIRS = ['src/renderer/src', 'src/shared']

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (['node_modules', 'dist', 'build'].includes(e.name)) continue
      walk(p, out)
    } else if (/\.(ts|tsx)$/.test(e.name)) out.push(p)
  }
  return out
}

const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)))
const blob = files.map((f) => ({ f, text: fs.readFileSync(f, 'utf8') }))

// 名单文件与 channels.ts 都不算调用方
const isRegistry = (p) =>
  /messagepack-channel-routing\.ts$/.test(p) || /lib\/ipc\/channels\.ts$/.test(p)

const rows = []
for (const [key, literal] of literals) {
  const callers = []
  const keyRe = new RegExp(`\\bIPC\\.${key}\\b`)
  for (const { f, text } of blob) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/')
    if (isRegistry(rel)) continue
    if (text.includes(`'${literal}'`) || text.includes(`"${literal}"`) || keyRe.test(text)) {
      callers.push(rel)
    }
  }
  // 分类：名单优先（形态由名单定义），名单里没有再看是否零调用方
  let kind = 'invoke'
  if (eventSet.has(literal)) kind = 'event'
  else if (sendSet.has(literal)) kind = 'send'
  else if (!invokeSet.has(literal)) kind = 'unknown'

  rows.push({ key, literal, kind, callers })
}

const byKind = (k) => rows.filter((r) => r.kind === k)
const withCallers = rows.filter((r) => r.callers.length > 0)

console.log(`\n有真实调用方 ${withCallers.length} 条 / 零调用方 ${rows.length - withCallers.length} 条`)
for (const k of ['invoke', 'event', 'send', 'unknown']) {
  const list = byKind(k)
  const used = list.filter((r) => r.callers.length > 0).length
  console.log(`  ${k.padEnd(8)} 共 ${String(list.length).padStart(3)} 条，其中有调用方 ${used}`)
}

// ── 4. 真正该验的候选：invoke 类且有调用方 ────────────────────
const shouldProbe = byKind('invoke').filter((r) => r.callers.length > 0)
console.log(`\n── 探针该验的（invoke 类 + 有调用方）${shouldProbe.length} 条 ──`)
for (const r of shouldProbe.sort((a, b) => a.literal.localeCompare(b.literal))) {
  console.log(`  ${r.literal.padEnd(34)} <- ${r.callers.slice(0, 2).join(', ')}`)
}

const eventWithCallers = byKind('event').filter((r) => r.callers.length > 0)
console.log(`\n── 不该 invoke 的（event 类，只该 on）${eventWithCallers.length} 条 ──`)
console.log('  ' + eventWithCallers.map((r) => r.literal).sort().join('\n  '))

fs.writeFileSync(
  path.join(ROOT, '.wishful-claw/notes/unregistered-audit.json'),
  JSON.stringify({ rows, invokeSet: [...invokeSet], sendSet: [...sendSet], eventSet: [...eventSet] }, null, 2),
  'utf8'
)
console.log('\n明细已写入 .wishful-claw/notes/unregistered-audit.json')
