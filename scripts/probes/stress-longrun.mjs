// 长压测：判定「线性泄漏」还是「缓存平台期」。
//
// 判据：
//   泄漏   = 每一圈 GC 后的 Private 都创新高，且不回落（斜率恒定）
//   缓存   = 前几圈涨，之后进平台期，GC 后回落并稳定
//   噪声   = 无方向性上下跳（之前 4 圈看到的就是这个，heap Δ 在 -2 ~ +18 之间乱跳）
//
// 为什么每圈都 GC：
//   不 GC 的话 Private 里混着惰性垃圾，涨多少都能解释成「还没回收」，永远判不出来。
//   GC 之后还剩的才是活对象 / 引擎自身的原生分配。
//
// 用法: node stress-longrun.mjs [--port 9334] [--cycles 15]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '15'))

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

const SAMPLE = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize / 1048576),
  nodes: document.getElementsByTagName('*').length,
  msgNodes: document.querySelectorAll('[data-message-content] *').length
})`

const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return 'ok'
})()`

const sessionCount = Number(await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`))
console.log(`会话数 ${sessionCount}，跑 ${cycles} 圈；每圈结束强制 GC 后记读数\n`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

// 统一回到会话 0 作为基准点，避免「停在不同会话」造成的口径漂移
async function settle() {
  await evalJs(clickNth(0))
  await new Promise((r) => setTimeout(r, 800))
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 1200))
  return JSON.parse(await evalJs(SAMPLE))
}

console.log(pad('圈', 4) + padL('heap', 7) + padL('nodes', 8) + padL('rendererPriv', 14) + padL('gpuPriv', 10) + padL('树Private', 12))
console.log('-'.repeat(58))

const series = []
for (let c = 0; c <= cycles; c++) {
  if (c > 0) {
    // 完整走一圈会话再回到基准点
    for (let s = 1; s < sessionCount; s++) {
      await evalJs(clickNth(s))
      await new Promise((r) => setTimeout(r, 700))
    }
  }
  const m = await settle()
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const g = tree.rows.find((x) => x.role === 'gpu')
  const point = {
    cycle: c,
    heap: m.heap,
    nodes: m.nodes,
    rendererPriv: r ? r.privMB : 0,
    gpuPriv: g ? g.privMB : 0,
    treePriv: tree.privTotalMB
  }
  series.push(point)
  console.log(
    pad(c, 4) + padL(point.heap, 7) + padL(point.nodes, 8) + padL(point.rendererPriv, 14) + padL(point.gpuPriv, 10) + padL(point.treePriv, 12)
  )
}

// 趋势判定：拿后半段做线性拟合，斜率接近 0 才算稳定
function slopeOf(values) {
  const n = values.length
  if (n < 2) return 0
  const meanX = (n - 1) / 2
  const meanY = values.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (i - meanX) * (values[i] - meanY)
    den += (i - meanX) ** 2
  }
  return den === 0 ? 0 : num / den
}

const half = series.slice(Math.floor(series.length / 2))
const sHeap = slopeOf(half.map((p) => p.heap))
const sPriv = slopeOf(half.map((p) => p.rendererPriv))
const sTree = slopeOf(half.map((p) => p.treePriv))

console.log('\n=== 后半段斜率（MB / 圈）===')
console.log(`renderer heap     ${sHeap.toFixed(2)}  ${Math.abs(sHeap) < 1.5 ? '✅ 稳定' : '⚠️ 上涨'}`)
console.log(`renderer Private  ${sPriv.toFixed(2)}  ${Math.abs(sPriv) < 2.0 ? '✅ 稳定' : '⚠️ 上涨'}`)
console.log(`进程树 Private    ${sTree.toFixed(2)}  ${Math.abs(sTree) < 3.0 ? '✅ 稳定' : '⚠️ 上涨'}`)

const first = series[0]
const last = series[series.length - 1]
console.log(`\n全程：renderer Private ${first.rendererPriv} → ${last.rendererPriv}MB (Δ${(last.rendererPriv - first.rendererPriv).toFixed(1)})`)
console.log(`      进程树 Private   ${first.treePriv} → ${last.treePriv}MB (Δ${(last.treePriv - first.treePriv).toFixed(1)})`)

ws.close()
