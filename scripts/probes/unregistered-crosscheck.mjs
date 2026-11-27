// 交叉比对：日志里报「未登记 channel」的，哪些真的有人调用。
//
// 第一版把 `messagepack-channel-routing.ts` 当成了调用方，是错的 ——
// 那文件只是一张「哪些通道走二进制」的**白名单**，不是调用点。
// 真正的调用方必须是业务代码（hooks / components / stores / lib 非名单）。
//
// 这一步是判断严重性的关键：
//   有真实调用方 → UI 会触发 → 用户真会遇到「点了没反应」
//   零调用方     → 死声明   → 只是噪音
//
// 跑法：node scripts/probes/unregistered-crosscheck.mjs [logPath]

import fs from 'node:fs'

const audit = JSON.parse(
  fs.readFileSync('.wishful-claw/notes/unregistered-audit.json', 'utf8')
)
const logPath = process.argv[2] ?? 'C:/Users/龚翼/.wishful-claw-dev/logs/2026-11-10.log'
const log = fs.readFileSync(logPath, 'utf8').split(/\r?\n/)

const warned = new Set()
for (const l of log) {
  const m = l.match(/未登记 channel [`']([^`']+)[`']/)
  if (m) warned.add(m[1])
}

// 名单文件不算调用方。同理 channels.ts 本身已在上游剔除。
const isRegistry = (p) =>
  /messagepack-channel-routing\.ts$/.test(p) || /lib\/ipc\/channels\.ts$/.test(p)

console.log(`日志里报未登记的通道数：${warned.size}`)

const usedMap = new Map(audit.used.map((r) => [r.literal, r]))
const deadSet = new Set(audit.dead.map((r) => r.literal))

const realCallers = []
const registryOnly = []
const noCaller = []
const notInChannels = []

for (const c of warned) {
  if (usedMap.has(c)) {
    const callers = usedMap.get(c).callers.filter((p) => !isRegistry(p))
    if (callers.length) realCallers.push([c, callers])
    else registryOnly.push(c)
  } else if (deadSet.has(c)) noCaller.push(c)
  else notInChannels.push(c)
}

console.log(`  有真实业务调用方：${realCallers.length}   ← 这些会影响使用`)
console.log(`  只在白名单里出现（等价零调用方）：${registryOnly.length}`)
console.log(`  零调用方：${noCaller.length}  ${noCaller.join(', ')}`)
console.log(`  channels.ts 里没有（事件名，本就该由壳主动推）：${notInChannels.length}`)
if (notInChannels.length) console.log(`    ${notInChannels.join(', ')}`)

if (realCallers.length) {
  console.log('\n=== 有真实调用方（UI 真会触发）===')
  for (const [c, cs] of realCallers.sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${c.padEnd(36)} <- ${cs.join(', ')}`)
  }
}

if (registryOnly.length) {
  console.log('\n=== 只在白名单里（声明了但从没人发）===')
  console.log('  ' + registryOnly.sort().join('\n  '))
}

fs.writeFileSync(
  '.wishful-claw/notes/unregistered-crosscheck.json',
  JSON.stringify({ realCallers, registryOnly, noCaller, notInChannels }, null, 2),
  'utf8'
)
