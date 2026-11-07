// 切会话泄漏定位探针：把「堆涨」拆成可归因的几个口子。
//
// 为什么要写这个 —— `stress-cycle.mjs` 只报了「同一会话跨圈 heap +37MB」，
// 但 heap 是个汇总数字，涨的原因可能是：
//   ① DOM/监听器没解绑（nodes 不变，但 listeners 涨）
//   ② zustand store 里的 Map/Array 只增不减（切换时 push 了新条目）
//   ③ 模块级缓存（Map/Set）键是 sessionId，没人删
//   ④ 真的只是「还没到 GC 时机」，多等一会就掉
//
// 判据设计：每一项都必须**独立可观测**，否则又是「heap 涨了不知道为啥」。
//
// 用法: node scripts/probes/session-leak-attrib.mjs [--port 9334] [--cycles 5] [--gap 1200]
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
const cycles = Number(argOf('--cycles', '5'))
const gap = Number(argOf('--gap', '1200'))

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
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    allowUnsafeEvalBlockedByCSP: true,
  })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + (r.result?.description ?? ''))
  return r.result?.value
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 采集：堆 + 监听器 + DOM + 各 store 的条目数
// store 探针通过 zustand 的 getState 拿，拿不到就报 null，不编造
const SAMPLE = `(() => {
  const m = performance.memory || {}
  const out = {
    heap: m.usedJSHeapSize ? +(m.usedJSHeapSize / 1048576).toFixed(1) : null,
    total: m.totalJSHeapSize ? +(m.totalJSHeapSize / 1048576).toFixed(1) : null,
    nodes: document.querySelectorAll('*').length,
    msgNodes: document.querySelectorAll('[data-message-content] *').length,
    imgs: document.querySelectorAll('img').length,
  }
  return out
})()`

const PERF = `(() => {
  const p = performance.metrics ?? null
  return p
})()`

// 监听器数只能从 Performance.getMetrics 拿，单独走一条
const getMetrics = async () => {
  const r = await send('Performance.enable').catch(() => null)
  const m = await send('Performance.getMetrics').catch(() => null)
  if (!m?.metrics) return {}
  const o = {}
  for (const { name, value } of m.metrics) o[name] = value
  return o
}

const COUNTS = `(() => {
  // 把能摸到的全局 store 都数一遍条目数。取不到就 null，不猜。
  const pick = (path) => {
    try {
      const [a, b] = path.split('.')
      let v = window
      for (const k of path.split('.')) { v = v?.[k]; if (v === undefined) return null }
      return v
    } catch { return null }
  }
  const sizeOf = (v) => {
    if (!v) return null
    if (v instanceof Map || v instanceof Set) return v.size
    if (Array.isArray(v)) return v.length
    if (typeof v === 'object') return Object.keys(v).length
    return null
  }
  const out = {}
  for (const k of ['__wishfulStores', '__ZUSTAND_STORES']) {
    const s = window[k]
    if (s && typeof s === 'object') {
      for (const name of Object.keys(s)) {
        const st = s[name]?.getState?.() ?? s[name]
        if (!st || typeof st !== 'object') continue
        const sub = {}
        for (const key of Object.keys(st)) {
          const sz = sizeOf(st[key])
          if (sz !== null) sub[key] = sz
        }
        out[name] = sub
      }
    }
  }
  return Object.keys(out).length ? out : null
})()`

console.log(`会话切换泄漏归因：${cycles} 圈，每步等 ${gap}ms 后 GC 再采样（CDP :${port}）`)
console.log('页面：', page.title)

// 先稳稳 GC 一次，建立基线
await send('HeapProfiler.enable').catch(() => null)
await send('HeapProfiler.collectGarbage')
await sleep(300)

const before = await evalJs(SAMPLE)
const metricBefore = await getMetrics()
const countsBefore = await evalJs(COUNTS)

console.log('\n=== 基线 ===')
console.log(JSON.stringify(before))
console.log(`JSEventListeners=${metricBefore.JSEventListeners}  Nodes=${metricBefore.Nodes}  LayoutObjects=${metricBefore.LayoutObjects}`)
if (countsBefore) console.log('store 条目数：', JSON.stringify(countsBefore))
else console.log('store 条目数：（渲染层没把 store 挂到 window，跳过）')

const sessionCount = await evalJs(
  `document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`
)
console.log(`\n会话数 ${sessionCount}，开始循环…\n`)

const records = []

for (let c = 1; c <= cycles; c++) {
  for (let s = 0; s < sessionCount; s++) {
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
      if (items[${s}]) items[${s}].click()
    })()`)
    await sleep(gap)
    await send('HeapProfiler.collectGarbage')
    await sleep(250)

    const smp = await evalJs(SAMPLE)
    const met = await getMetrics()
    records.push({
      cycle: c,
      idx: s,
      ...smp,
      listeners: met.JSEventListeners ?? null,
      domNodes: met.Nodes ?? null,
      layout: met.LayoutObjects ?? null,
    })
  }
  // 每圈结束打一行汇总
  const last = records.slice(-sessionCount)
  console.log(
    `圈 ${c}：` +
      last
        .map((r) => `[${r.idx}] heap=${r.heap ?? '?'} L=${r.listeners ?? '?'} nodes=${r.domNodes ?? '?'}`)
        .join('  ')
  )
}

const after = await evalJs(SAMPLE)
const metricAfter = await getMetrics()
const countsAfter = await evalJs(COUNTS)

console.log('\n=== 结束 ===')
console.log(JSON.stringify(after))
console.log(`JSEventListeners=${metricAfter.JSEventListeners}  Nodes=${metricAfter.Nodes}  LayoutObjects=${metricAfter.LayoutObjects}`)
if (countsAfter) console.log('store 条目数：', JSON.stringify(countsAfter))

// 跨圈同会话对比
console.log('\n=== 同一会话跨圈对比 ===')
let worst = 0
for (let s = 0; s < sessionCount; s++) {
  const rows = records.filter((r) => r.idx === s)
  if (rows.length < 2) continue
  const first = rows[0]
  const last = rows[rows.length - 1]
  const dh = (last.heap ?? 0) - (first.heap ?? 0)
  const dl = (last.listeners ?? 0) - (first.listeners ?? 0)
  const dn = (last.domNodes ?? 0) - (first.domNodes ?? 0)
  worst = Math.max(worst, dh)
  const flag = Math.abs(dh) > 15 || Math.abs(dl) > 20 ? 'WARN' : 'ok  '
  console.log(
    `[${s}] heap ${first.heap} → ${last.heap} (Δ${dh > 0 ? '+' : ''}${dh.toFixed(1)})   ` +
      `listeners ${first.listeners} → ${last.listeners} (Δ${dl})   ` +
      `dom ${first.domNodes} → ${last.domNodes} (Δ${dn})   ${flag}`
  )
}

// 归因
console.log('\n=== 归因 ===')
const dHeap = (after.heap ?? 0) - (before.heap ?? 0)
const dLis = (metricAfter.JSEventListeners ?? 0) - (metricBefore.JSEventListeners ?? 0)
const dDom = (metricAfter.Nodes ?? 0) - (metricBefore.Nodes ?? 0)
const dLayout = (metricAfter.LayoutObjects ?? 0) - (metricBefore.LayoutObjects ?? 0)

console.log(`heap         ${before.heap} → ${after.heap}  (Δ${dHeap > 0 ? '+' : ''}${dHeap.toFixed(1)} MB)`)
console.log(`JSEventList  ${metricBefore.JSEventListeners} → ${metricAfter.JSEventListeners}  (Δ${dLis})`)
console.log(`DOM Nodes    ${metricBefore.Nodes} → ${metricAfter.Nodes}  (Δ${dDom})`)
console.log(`LayoutObjects ${metricBefore.LayoutObjects} → ${metricAfter.LayoutObjects}  (Δ${dLayout})`)

console.log('\n判读：')
if (dLis > 50) {
  console.log(`  ⚠️ 监听器涨了 ${dLis} 个 —— 有 addEventListener 没配对 removeEventListener`)
} else {
  console.log(`  ✓ 监听器稳定（Δ${dLis}）—— 不是监听器泄漏`)
}
if (dDom > 200) {
  console.log(`  ⚠️ DOM 节点涨了 ${dDom} —— 有组件没卸载`)
} else {
  console.log(`  ✓ DOM 稳定（Δ${dDom}）—— 不是组件未卸载`)
}
if (dLayout > 200) {
  console.log(`  ⚠️ LayoutObjects 涨了 ${dLayout} —— 有游离的布局对象被持有`)
} else {
  console.log(`  ✓ LayoutObjects 稳定（Δ${dLayout}）`)
}
if (Math.abs(dLis) <= 50 && Math.abs(dDom) <= 200 && dHeap > 15) {
  console.log('  ⇒ 监听器与 DOM 都稳，堆却涨 ⇒ 纯 JS 对象（store / 模块级缓存 / 闭包）在累积')
}

ws.close()
