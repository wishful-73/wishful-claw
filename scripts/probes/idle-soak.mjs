#!/usr/bin/env node
/**
 * idle-soak.mjs —— 空闲挂机内存基线监测（T-150 第三步的验收判据）。
 *
 * 与 `stress-longrun.mjs` 的区别：
 *   - `stress-*` 是**加压**看会不会线性涨（找泄漏）
 *   - 本脚本是**不动**看会不会自己涨（找 drift / 缓存失控）
 *
 * 为什么需要它：T-031/045/049 修的是「有负载时的放大链路」，
 * 已做过反向验证。但「挂 8 小时」这种纯时间维度没人验过 ——
 * worker 的闲置淘汰（T-040：2 小时 + 上限 8 条）到底触不触发、
 * LOH 会不会缓慢回堆积，只有真等才能看出来。
 *
 * 判据（按优先级）：
 *   1. **WARN**  managed 相对首次采样涨幅 > 50% 且 > 50 MB
 *   2. **WARN**  LOH 相对首次采样涨幅 > 100 MB
 *   3. **WARN**  进程树 private 相对首次采样涨幅 > 200 MB
 *   4. **PASS**  以上皆无
 *
 * 用法：
 *   node scripts/probes/idle-soak.mjs --port 9334 --minutes 120 --interval 300
 *   node scripts/probes/idle-soak.mjs --port 9334 --minutes 1 --interval 10   # 快速自测
 */

import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}

const port = Number(argOf('--port', '9334'))
const minutes = Number(argOf('--minutes', '120'))
const intervalSec = Number(argOf('--interval', '300'))

const MB = 1024 * 1024
const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

// ── CDP 连接 ──────────────────────────────────────────────────
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && t.url.includes('5273')) ?? targets.find((t) => t.type === 'page')
if (!page) {
  console.error('找不到页面目标')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
})

let msgId = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})

const evaluate = (expression, awaitPromise = false) =>
  new Promise((res, rej) => {
    const i = ++msgId
    pending.set(i, (m) => {
      if (m.result?.exceptionDetails) {
        return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)))
      }
      res(m.result?.result?.value)
    })
    ws.send(JSON.stringify({
      id: i,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise, returnByValue: true }
    }))
  })

/** 读 worker 内存快照；老 worker 无字段时返回 null（不是 0）。 */
async function workerSnapshot() {
  try {
    const raw = await evaluate(
      `(async () => {
         try {
           const s = await window.api.invoke('diagnostics:memory')
           const w = s && s.worker
           return JSON.stringify(w ?? null)
         } catch { return null }
       })()`,
      true
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** 强制 GC 后读 renderer 堆 —— 不 GC 的话读数没意义。 */
async function rendererHeap() {
  try {
    await evaluate('window.gc && window.gc()', false)
    const usage = await evaluate('JSON.stringify(performance.memory ? {used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize} : null)')
    return usage ? JSON.parse(usage) : null
  } catch {
    return null
  }
}

const samples = []
const started = Date.now()
const totalMs = minutes * 60 * 1000

console.log(`空闲挂机监测：${minutes} 分钟，每 ${intervalSec}s 采样一次，端口 ${port}`)
console.log('时间      workerWs   managed   LOH      sessions  renderer   treePrivate')
console.log('─'.repeat(78))

while (Date.now() - started <= totalMs) {
  const w = await workerSnapshot()
  const r = await rendererHeap()
  let tree = null
  try {
    tree = sampleTree()
  } catch {
    tree = null
  }

  const privateMb = typeof tree?.privTotalMB === 'number' ? tree.privTotalMB : null
  const row = {
    t: Math.round((Date.now() - started) / 1000),
    workerWsMb: w?.workingSetBytes != null ? +(w.workingSetBytes / MB).toFixed(1) : null,
    managedMb: w?.managedBytes != null ? +(w.managedBytes / MB).toFixed(1) : null,
    lohMb: w?.largeObjectHeapBytes != null ? +(w.largeObjectHeapBytes / MB).toFixed(1) : null,
    sessions: w?.sessionCount ?? null,
    rendererMb: r?.used != null ? +(r.used / MB).toFixed(1) : null,
    privateMb: privateMb != null ? +privateMb.toFixed(1) : null
  }
  samples.push(row)

  const pad = (v, n = 8) => (v == null ? 'n/a' : String(v)).padEnd(n)
  console.log(
    `${String(row.t).padStart(5)}s   ${pad(row.workerWsMb)}  ${pad(row.managedMb)}  ${pad(row.lohMb)}  ${pad(row.sessions)}  ${pad(row.rendererMb)}  ${pad(row.privateMb)}`
  )

  if (Date.now() - started + intervalSec * 1000 > totalMs) break
  await new Promise((r2) => setTimeout(r2, intervalSec * 1000))
}

// ── 判定 ──────────────────────────────────────────────────────
const first = samples[0]
const last = samples[samples.length - 1]
const warnings = []

const delta = (k) => {
  if (first[k] == null || last[k] == null) return null
  return +(last[k] - first[k]).toFixed(1)
}

const dManaged = delta('managedMb')
const dLoh = delta('lohMb')
const dPrivate = delta('privateMb')

if (dManaged != null && dManaged > 50 && last.managedMb > first.managedMb * 1.5) {
  warnings.push(`managed 涨 ${dManaged} MB（${first.managedMb} → ${last.managedMb}），超 50% 且 >50MB`)
}
if (dLoh != null && dLoh > 100) {
  warnings.push(`LOH 涨 ${dLoh} MB（${first.lohMb} → ${last.lohMb}）`)
}
if (dPrivate != null && dPrivate > 200) {
  warnings.push(`进程树 private 涨 ${dPrivate} MB（${first.privateMb} → ${last.privateMb}）`)
}

console.log('─'.repeat(78))
console.log(`采样 ${samples.length} 次，跨度 ${last.t}s`)
console.log(`变化：managed ${dManaged ?? 'n/a'} MB / LOH ${dLoh ?? 'n/a'} MB / private ${dPrivate ?? 'n/a'} MB`)
if (warnings.length === 0) {
  console.log('判定：PASS —— 空闲期无显著增长')
} else {
  console.log('判定：WARN')
  for (const w of warnings) console.log('  - ' + w)
}

ws.close()
process.exit(warnings.length === 0 ? 0 : 1)
