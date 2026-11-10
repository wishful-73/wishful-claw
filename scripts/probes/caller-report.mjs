// 给 72 条真缺口打上「有没有真实调用方」的标注。
//
// 这是判断严重性的分水岭：
//   - 有调用方 ⇒ 用户点得到、点了报错/没反应 ⇒ 真缺陷
//   - 没调用方 ⇒ 只是登记表里的死名字，用户永远碰不到 ⇒ 记账即可
//
// 判据：在 src/renderer/src 全部 .ts/.tsx 里搜 IPC.<KEY>、'<channel>' 字面量两种形态。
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

const invokeSet = readSet(routing, 'MESSAGEPACK_INVOKE_CHANNELS')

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

const gaps = json.unknown.map((r) => r.channel).filter((c) => invokeSet.has(c))

const rows = []
for (const channel of gaps) {
  // 形态一：channels.ts 里的常量名，反查出 KEY
  let key = null
  const chSrc = readFileSync('src/renderer/src/lib/ipc/channels.ts', 'utf8')
  const km = chSrc.match(new RegExp(`^\\s{2}([A-Z][A-Z_0-9]*)\\s*:\\s*'${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`, 'm'))
  if (km) key = km[1]

  const hits = []
  for (const { path, text } of sources) {
    if (path.endsWith('channels.ts')) continue
    if (path.endsWith('messagepack-channel-routing.ts')) continue
    if (key && text.includes(`IPC.${key}`)) hits.push(path)
    else if (text.includes(`'${channel}'`) || text.includes(`"${channel}"`)) hits.push(path)
  }
  rows.push({ channel, key, callers: [...new Set(hits)] })
}

const used = rows.filter((r) => r.callers.length > 0)
const dead = rows.filter((r) => r.callers.length === 0)

console.log(`真缺口 ${rows.length} 条：有调用方 ${used.length}，零调用方 ${dead.length}\n`)
console.log('=== 有调用方（用户点得到，点了会坏）===')
for (const r of used.sort((a, b) => a.channel.localeCompare(b.channel))) {
  const short = r.callers.map((p) => p.replace('src/renderer/src/', '')).slice(0, 2).join(', ')
  console.log(`  ${r.channel.padEnd(32)} ${short}${r.callers.length > 2 ? ` (+${r.callers.length - 2})` : ''}`)
}
console.log('\n=== 零调用方（死名字，用户碰不到）===')
console.log('  ' + dead.map((r) => r.channel).join('\n  '))
