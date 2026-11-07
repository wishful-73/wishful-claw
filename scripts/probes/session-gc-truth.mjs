// 切会话「到底漏不漏」的终审判据：GC 前后对比 + 进程级内存。
//
// 为什么需要这个 —— 现有两个探针给出相反结论，且都不算错：
//   stress-cycle.mjs      只在开头 GC 一次，循环内不 GC ⇒ 报「堆涨 +37」
//   session-leak-attrib   每轮都 GC ⇒ 报「几乎不涨」
//
// 差别不是谁对谁错，是**测的东西不一样**：
//   「没 GC 的堆涨」可能只是垃圾还没到回收时机（正常）
//   「GC 后回不去」才是泄漏
//
// 兄弟给的判据原话：「GC 后回得去就不是泄漏。」
// 所以这里严格按它执行：每一步都
//   ① 切一次会话 → ② 等渲染稳定 → ③ 强制 GC → ④ 采样
// 并且**额外记录 GC 前的读数**，好看出「这一轮产生了多少可回收垃圾」。
//
// 同时打进程级 private（.NET worker 与 renderer），因为 renderer 的 V8 堆
// 回得去、进程 private 却涨，说明是原生侧（DOM/C++ 对象/共享内存）在涨，
// 那是另一条线，不能混在一起说「没泄漏」。
//
// 用法: node scripts/probes/session-gc-truth.mjs [--port 9334] [--cycles 6] [--gap 1300]
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}

const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '6'))
const gap = Number(argOf('--gap', '1300'))

// ---------- 进程级采样（复用 proc-tree 的口径）----------
function procRows() {
  const ps = join(here, '..', 'probes', 'proc-tree.ps1')
  let out
  try {
    out = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps],
      { encoding: 'utf8', timeout: 60000 }
    )
  } catch (e) {
    return null
  }
  return out
}

// ---------- CDP ----------
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`CDP :${port} 上没有 page 目标`)
  process.exit(3)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waiters = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && waiters.has(msg.id)) {
    const { resolve, reject } = waiters.get(msg.id)
    waiters.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
})
await new Promise((r) => ws.addEventListener('open', r, { once: true }))

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq
    waiters.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const SAMPLE = `({
  heap: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1),
  total: +(performance.memory.totalJSHeapSize / 1048576).toFixed(1),
  nodes: document.getElementsByTagName('*').length,
  msgNodes: document.querySelectorAll('[data-message-content] *').length
})`

await send('HeapProfiler.enable').catch(() => null)
await send('Performance.enable').catch(() => null)

const sessionCount = await evalJs(
  `document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`
)
console.log(`会话数 ${sessionCount}，${cycles} 圈，每步等 ${gap}ms（CDP :${port}）`)
console.log('判据：强制 GC 后的读数必须回到同一量级；GC 前的涨落不算泄漏。\n')

// 基线：GC 前后各一次
await sleep(gap)
const basePre = await evalJs(SAMPLE)
await send('HeapProfiler.collectGarbage')
await sleep(400)
const basePost = await evalJs(SAMPLE)
const baseMet = (await send('Performance.getMetrics')).metrics.reduce((a, m) => ((a[m.name] = m.value), a), {})

console.log(`基线（GC 前 ${basePre.heap}MB → GC 后 ${basePost.heap}MB，回收 ${(basePre.heap - basePost.heap).toFixed(1)}MB）`)
console.log(`  JSEventListeners=${baseMet.JSEventListeners}  Nodes=${baseMet.Nodes}  LayoutObjects=${baseMet.LayoutObjects}\n`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
console.log(pad('圈', 4) + pad('会话', 6) + padL('GC前', 8) + padL('GC后', 8) + padL('回收', 7) + padL('nodes', 9) + padL('listeners', 11))

const rows = []
for (let c = 1; c <= cycles; c++) {
  const line = []
  for (let s = 0; s < sessionCount; s++) {
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
      if (items[${s}]) items[${s}].click()
    })()`)
    await sleep(gap)

    const pre = await evalJs(SAMPLE)
    await send('HeapProfiler.collectGarbage')
    await sleep(400)
    const post = await evalJs(SAMPLE)
    const met = (await send('Performance.getMetrics')).metrics.reduce((a, m) => ((a[m.name] = m.value), a), {})

    rows.push({ cycle: c, idx: s, pre: pre.heap, post: post.heap, nodes: met.Nodes, listeners: met.JSEventListeners })
    line.push(
      pad(c, 4) + pad(s, 6) + padL(pre.heap, 8) + padL(post.heap, 8) +
      padL((pre.heap - post.heap).toFixed(1), 7) + padL(met.Nodes, 9) + padL(met.JSEventListeners, 11)
    )
  }
  console.log(line.join('\n'))
  console.log('')
}

// ---------- 终审 ----------
console.log('=== 每条会话：第 1 圈 GC 后 vs 最后一圈 GC 后 ===')
let worstPost = 0
let worstIdx = -1
for (let s = 0; s < sessionCount; s++) {
  const r = rows.filter((x) => x.idx === s)
  if (r.length < 2) continue
  const a = r[0]
  const b = r[r.length - 1]
  const d = b.post - a.post
  if (d > worstPost) {
    worstPost = d
    worstIdx = s
  }
  const flag = d > 10 ? 'WARN' : 'ok  '
  console.log(
    `[${s}] GC后 ${a.post} → ${b.post} (Δ${d > 0 ? '+' : ''}${d.toFixed(1)}MB)   ` +
      `nodes ${a.nodes} → ${b.nodes} (Δ${b.nodes - a.nodes})   ` +
      `listeners ${a.listeners} → ${b.listeners} (Δ${b.listeners - a.listeners})   ${flag}`
  )
}

console.log('\n=== 进程级（GC 管不到的部分）===')
const tree = procRows()
if (tree) {
  const lines = tree.split(/\r?\n/).filter((l) => /\d/.test(l))
  console.log(lines.slice(0, 2).join('\n'))
  const sum = lines.find((l) => /合计|total/i.test(l))
  if (sum) console.log(sum)
} else {
  console.log('（proc-tree.ps1 取不到，跳过）')
}

console.log('\n=== 判定 ===')
if (worstPost <= 10) {
  console.log(`✓ GC 后回落（最差 Δ+${worstPost.toFixed(1)}MB，阈值 10）⇒ 不是 JS 堆泄漏`)
  console.log('  stress-cycle 报的「+37MB」是未 GC 的可回收垃圾，不是泄漏。')
} else {
  console.log(`⚠️ 会话 [${worstIdx}] GC 后仍涨 +${worstPost.toFixed(1)}MB ⇒ 真泄漏，要查该会话的数据结构`)
}

ws.close()
