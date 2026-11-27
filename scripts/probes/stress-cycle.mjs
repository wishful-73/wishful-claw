// 循环切会话压测：最硬的泄漏判据。
//
// 为什么不用「总内存涨了多少」：
//   不同会话的消息量差几十倍（实测 msgNodes 89 ~ 1451），DOM 节点数和
//   渲染内存本来就随会话变。看总量涨了 200MB 很可能只是切到了一条长会话，
//   下一轮切回去又掉下来。那是噪声，不是泄漏。
//
// 真正的判据只有一条：
//   **切换回同一条会话时，读数必须回到同一个值。**
//   若第 1 轮 A 是 71MB/735 节点，第 5 轮 A 变成 200MB/2000 节点 => 泄漏。
//
// 用法: node stress-cycle.mjs [--port 9334] [--cycles 4] [--gap 900]
//   --cycles 完整循环圈数（一圈 = 把每条会话各点一次）
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '4'))

// Windows 上 ESM 动态 import 必须是 file:// URL，直接给 "D:\..." 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME
const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) { console.error('no page'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 60000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? 'eval error')
  return r.result.value
}

// 采样：JS 堆 + DOM + 当前会话标识（标题文本前 20 字，用来确认真的切过去了）
const SAMPLE = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize / 1048576),
  total: Math.round(performance.memory.totalJSHeapSize / 1048576),
  nodes: document.getElementsByTagName('*').length,
  msgNodes: document.querySelectorAll('[data-message-content] *').length,
  imgs: document.querySelectorAll('img').length,
  title: (() => {
    const el = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
      .find(b => /bg-accent/.test(b.className))
    return el ? el.textContent.trim().slice(0, 14) : '?'
  })()
})`

const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return items[${i}].textContent.trim().slice(0, 14)
})()`

const sessionCount = Number(await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`))
console.log(`会话数 ${sessionCount}，循环 ${cycles} 圈（每圈每个会话点一次）\n`)

// 先 GC 建立干净基线
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1200))
const treeBase = sampleTree(0)
const rendererBase = treeBase.rows.find((r) => r.role === 'renderer')
console.log(`基线：renderer WS ${rendererBase.wsMB}MB Private ${rendererBase.privMB}MB，进程树 Private ${treeBase.privTotalMB}MB\n`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
console.log(pad('圈', 4) + pad('会话', 16) + padL('GC前', 7) + padL('GC后', 7) + padL('nodes', 8) + padL('msg', 7) + padL('img', 6))

const matrix = [] // matrix[sessionIdx] = [{cycle, heap, nodes}]

// ⚠️ 2026-11-07 修正判据（曾经误报）：
// 原来循环内**不 GC**，直接拿 `performance.memory.usedJSHeapSize` 比跨圈读数，
// 阈值 dh >= 8 就判 WARN。实测 6 圈报出 4 条「+23~+30MB 泄漏」，全是假的：
// 同一批会话切完，每次采样前补一次 `HeapProfiler.collectGarbage`，读数回到
// Δ+0.4~0.6MB，nodes / JSEventListeners 全部 Δ0。
//
// 根本原因：切会话会产生大量可回收垃圾（旧消息 VDOM、被替换的数组副本），
// 但 V8 不会立刻回收。**没 GC 的读数涨落是垃圾量，不是持有量。**
// 兄弟的判据原话：「GC 后回得去就不是泄漏。」
//
// 所以现在每次采样都取两个读数：GC 前（看这轮产生多少垃圾）+ GC 后（看真实持有）。
// 判定只认 GC 后。
for (let c = 0; c < cycles; c++) {
  for (let s = 0; s < sessionCount; s++) {
    await evalJs(clickNth(s))
    await new Promise((r) => setTimeout(r, 1000))
    const beforeGc = JSON.parse(await evalJs(SAMPLE))
    await send('HeapProfiler.collectGarbage')
    await new Promise((r) => setTimeout(r, 350))
    const m = JSON.parse(await evalJs(SAMPLE))
    if (!matrix[s]) matrix[s] = []
    matrix[s].push({ cycle: c + 1, gcBefore: beforeGc.heap, ...m })
    console.log(
      pad(c + 1, 4) + pad(m.title, 16) + padL(beforeGc.heap, 7) + padL(m.heap, 7) +
      padL(m.nodes, 8) + padL(m.msgNodes, 7) + padL(m.imgs, 6)
    )
  }
  console.log('')
}

// 逐会话看趋势：同一会话跨圈的 **GC 后** 读数必须稳定
console.log('=== 同一会话跨圈对比（GC 后读数才是泄漏判据）===')
let suspicious = 0
for (let s = 0; s < matrix.length; s++) {
  const rows = matrix[s]
  if (!rows || rows.length < 2) continue
  const first = rows[0]
  const last = rows[rows.length - 1]
  const dh = last.heap - first.heap
  const dn = last.nodes - first.nodes
  // 阈值 10MB：低于这个量级属于 GC 时机差异，不是持有量增长
  const flag = dh >= 10 || dn >= 200 ? 'WARN' : 'ok'
  if (flag === 'WARN') suspicious++
  console.log(
    `${pad(first.title, 16)} heap ${padL(first.heap, 5)} → ${padL(last.heap, 5)} (Δ${padL(dh, 5)})` +
      `   nodes ${padL(first.nodes, 6)} → ${padL(last.nodes, 6)} (Δ${padL(dn, 6)})   ${flag}`
  )
}

// 结束态
const treeEnd = sampleTree(0)
const rendererEnd = treeEnd.rows.find((r) => r.role === 'renderer')
console.log(`\n结束：renderer WS ${rendererEnd.wsMB}MB Private ${rendererEnd.privMB}MB，进程树 Private ${treeEnd.privTotalMB}MB`)
console.log(`renderer Private Δ ${(rendererEnd.privMB - rendererBase.privMB).toFixed(1)}MB，进程树 Δ ${(treeEnd.privTotalMB - treeBase.privTotalMB).toFixed(1)}MB`)
console.log(`\n判定：${suspicious === 0 ? '✅ 同一会话跨圈读数稳定，无累积泄漏' : `⚠️ ${suspicious} 条会话跨圈读数上涨，需逐个查`}`)

ws.close()
