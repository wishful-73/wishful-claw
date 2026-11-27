// 原生计数器追踪：找出 Private 内存上涨时，到底哪个 Chromium 内部计数器在同步涨。
//
// 为什么这么做：
//   JS 堆不动（78MB 全程恒定）、DOM 节点不动（738 恒定），但 Private 每轮涨 4.9MB
//   => 涨的东西不在 JS 里，用堆快照查不到。只能看 Chromium 自己的计数器。
//
// 用法: node probe-metrics.mjs [--port 9334] [--cycles 8]
//
// 关注这些（涨了就有意义）：
//   Nodes / Documents / Frames         DOM 与文档对象（我们已知不涨，作对照）
//   JSEventListeners                   监听器泄漏最常见的形式
//   LayoutObjects / LayoutCount        布局对象与次数
//   RecalcStyleCount                   样式重算
//   Scripts / V8CompileCacheSize       V8 侧
//   TaskDuration / ScriptDuration       CPU 时间累计
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '8'))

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
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200))
  return r.result.value
}

await send('Performance.enable', { timeDomain: 'timeTicks' })

const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return 'ok'
})()`

const sessionCount = Number(await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`))

// 记录 DOM 附件类的东西：iframe / canvas / video / 大图
const EXTRA = `JSON.stringify({
  iframes: document.querySelectorAll('iframe').length,
  canvases: document.querySelectorAll('canvas').length,
  videos: document.querySelectorAll('video').length,
  bigImgs: [...document.querySelectorAll('img')].filter(i => i.naturalWidth * i.naturalHeight > 1000000).length,
  listeners: (() => { try { return performance.eventCounts ? [...performance.eventCounts].reduce((a,[,n])=>a+n,0) : -1 } catch { return -1 } })()
})`

async function snapMetrics() {
  const { metrics } = await send('Performance.getMetrics')
  const out = {}
  for (const m of metrics) out[m.name] = m.value
  return out
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(`会话数 ${sessionCount}，${cycles} 圈\n`)

const KEY = ['Nodes', 'Documents', 'Frames', 'JSEventListeners', 'LayoutObjects', 'LayoutCount', 'RecalcStyleCount', 'Scripts', 'V8CompileCacheSize']
const series = []

for (let c = 0; c <= cycles; c++) {
  if (c > 0) {
    for (let s = 1; s < sessionCount; s++) {
      await evalJs(clickNth(s))
      await new Promise((r) => setTimeout(r, 700))
    }
  }
  await evalJs(clickNth(0))
  await new Promise((r) => setTimeout(r, 1800))
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 1000))

  const met = await snapMetrics()
  const extra = JSON.parse(await evalJs(EXTRA))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  series.push({ c, priv: r?.privMB ?? 0, met, extra })
  console.log(`圈 ${pad(c, 3)} Private ${padL(r?.privMB ?? 0, 6)}MB  ` +
    KEY.map((k) => `${k}=${padL(met[k] ?? '-', 8)}`).join(' ') +
    `  iframe=${extra.iframes} canvas=${extra.canvases} video=${extra.videos}`)
}

console.log('\n=== 各计数器全程变化（只列真正涨了的）===')
const first = series[0].met
const last = series[series.length - 1].met
const grown = Object.keys(last)
  .map((k) => ({ k, d: last[k] - (first[k] ?? 0), abs: last[k] }))
  .filter((x) => x.d > 0)
  .sort((a, b) => b.d - a.d)

if (!grown.length) {
  console.log('（没有任何计数器增长）')
} else {
  for (const g of grown.slice(0, 20)) {
    const perCycle = (g.d / cycles).toFixed(2)
    console.log(`${pad(g.k, 26)} +${padL(g.d, 10)}  终值 ${padL(g.abs, 10)}  (${perCycle}/圈)`)
  }
}

console.log(`\nPrivate: ${series[0].priv} → ${series[series.length - 1].priv}MB (Δ${(series[series.length - 1].priv - series[0].priv).toFixed(1)})`)

ws.close()
