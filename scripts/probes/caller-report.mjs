// 给真缺口打上「有没有真实调用方」的标注。
//
// 这是判断严重性的分水岭：
//   - 有调用方 ⇒ 用户点得到、点了报错/没反应 ⇒ 真缺陷
//   - 没调用方 ⇒ 只是登记表里的死名字，用户永远碰不到 ⇒ 记账即可
//
// 判据：在 src/renderer/src 全部 .ts/.tsx 里搜 IPC.<KEY>、'<channel>' 字面量两种形态。
//
// ⚠ 三本账，别只看一本：
//   1. unknown  探针实际打过、桥里没实现     → 确定缺口
//   2. skipped  副作用黑名单挡住、探针没敢打 → 死活未知，**不是缺口也不是可用**
//   3. 两者都要按「有无调用方」分层看
//
// 只统计 unknown 会系统性虚低：25 条跳过里有 19 条渲染层真有调用方（process:kill /
// process:write / shell:abort 全在里面），把它们的调用方藏起来，等于把最痛的洞记成零。
//
// 用法（在仓库根目录跑）：
//   node scripts/probes/caller-report.mjs <channels.json>
//
// `<channels.json>` 是 `channels-runtime-probe.mjs` 的产出。默认取
// `.wishful-claw/notes/channels.json`（临时目录，不入库），别的路径用位置参数传。
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const inputPath = process.argv[2] ?? '.wishful-claw/notes/channels.json'
if (!existsSync(inputPath)) {
  console.error(`❌ 找不到通道快照：${inputPath}`)
  console.error('   先跑 probe-all-channels.mjs 产出，或把路径作为第一个参数传进来。')
  process.exit(1)
}

const json = JSON.parse(readFileSync(inputPath, 'utf8'))
const routing = readFileSync('src/renderer/src/lib/ipc/messagepack-channel-routing.ts', 'utf8')

function readSet(src, marker) {
  const start = src.indexOf(marker)
  const open = src.indexOf('[', start)
  let depth = 0
  let end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++
    else if (src[i] === ']') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const out = new Set()
  const re = /'([^']+)'|"([^"]+)"/g
  let m
  const body = src.slice(open, end + 1)
  while ((m = re.exec(body)) !== null) out.add(m[1] ?? m[2])
  return out
}

const sendSet = readSet(routing, 'MESSAGEPACK_SEND_CHANNELS')
const eventSet = readSet(routing, 'MESSAGEPACK_EVENT_CHANNELS')

/** 递归收集渲染层源码。 */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const files = walk('src/renderer/src')
const sources = files.map((f) => ({ path: f, text: readFileSync(f, 'utf8') }))

// 过滤口径：**排除事件与单向推送**，而不是「只保留 invoke 表」。
//
// 曾经写成 `filter((c) => invokeSet.has(c))`，把 `seedance-video:start|cancel|job-update`
// 和 `ssh:connection:get-secrets` 这 4 条**真缺口**也滤掉了 —— 它们既不在 invoke 表、
// 也不是事件，只是当初登记 channels.ts 时没进任何一张路由表。
// 「不在 invoke 表」不等于「不是调用通道」，负向判据比正向判据安全。
const gaps = json.unknown
  .map((r) => r.channel)
  .filter((c) => !eventSet.has(c) && !sendSet.has(c))

const channelsSrc = readFileSync('src/renderer/src/lib/ipc/channels.ts', 'utf8')

/** 从 channels.ts 反查某个通道字面量对应的常量名，用于匹配 IPC.<KEY> 写法。 */
function keyOf(channel) {
  const esc = channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = channelsSrc.match(new RegExp(`^\\s{2}([A-Z][A-Z_0-9]*)\\s*:\\s*'${esc}'`, 'm'))
  return m ? m[1] : null
}

/** 在渲染层源码里找某个通道的全部调用点。 */
function findCallers(channel) {
  const key = keyOf(channel)
  const hits = []
  for (const { path, text } of sources) {
    if (path.endsWith('channels.ts')) continue
    if (path.endsWith('messagepack-channel-routing.ts')) continue
    if (key && text.includes(`IPC.${key}`)) hits.push(path)
    else if (text.includes(`'${channel}'`) || text.includes(`"${channel}"`)) hits.push(path)
  }
  return { key, callers: [...new Set(hits)] }
}

const rows = gaps.map((channel) => ({ channel, ...findCallers(channel) }))

// 跳过项：探针因副作用没敢打，死活未知。它们既不进缺口，也绝不能悄无声息地消失。
const skippedRows = (json.skipped ?? []).map((r) => ({ channel: r.channel, ...findCallers(r.channel) }))

const used = rows.filter((r) => r.callers.length > 0)
const dead = rows.filter((r) => r.callers.length === 0)
const skippedUsed = skippedRows.filter((r) => r.callers.length > 0)
const skippedDead = skippedRows.filter((r) => r.callers.length === 0)

console.log(`真缺口 ${rows.length} 条：有调用方 ${used.length}，零调用方 ${dead.length}`)
console.log(
  `未判定 ${skippedRows.length} 条（副作用黑名单）：有调用方 ${skippedUsed.length}，零调用方 ${skippedDead.length}`
)
console.log(
  `⇒ 需要修的总面 = 缺口有调用方 ${used.length} + 未判定有调用方 ${skippedUsed.length} = ${used.length + skippedUsed.length} 条\n`
)

console.log('=== 有调用方（确定缺口，用户点得到、点了会坏）===')
for (const r of used.sort((a, b) => a.channel.localeCompare(b.channel))) {
  const short = r.callers.map((p) => p.replace('src/renderer/src/', '')).slice(0, 2).join(', ')
  console.log(`  ${r.channel.padEnd(32)} ${short}${r.callers.length > 2 ? ` (+${r.callers.length - 2})` : ''}`)
}

console.log('\n=== 有调用方（死活未判定：被黑名单挡住，必须源码核对）===')
for (const r of skippedUsed.sort((a, b) => a.channel.localeCompare(b.channel))) {
  const short = r.callers.map((p) => p.replace('src/renderer/src/', '')).slice(0, 2).join(', ')
  console.log(`  ${r.channel.padEnd(32)} ${short}${r.callers.length > 2 ? ` (+${r.callers.length - 2})` : ''}`)
}

console.log('\n=== 零调用方（死名字，用户碰不到，记账即可）===')
console.log('  ' + [...dead, ...skippedDead].map((r) => r.channel).sort().join('\n  '))
