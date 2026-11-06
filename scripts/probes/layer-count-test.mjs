// T-089 定向：renderer +2.63 MB/次、gpu +2.03 MB/次 —— 两条曲线几乎等量。
//
// 这个特征不指向 JS 堆（已实测堆恒定），而指向 **合成层 / 纹理**：
// 每块 layer 在 renderer 侧有 backing（tile 内存）在 GPU 侧有纹理，
// 数量一涨两边同步涨。这不是「量能解释的巧合」。
//
// 本脚本：CDP LayerTree.enable 后切会话 N 次，每轮记录
//   layers       —— 合成层个数（LayerTree.layerTreeDidChange 的 layers 长度）
//   documents / nodes / listeners —— 对照组，确认 DOM 侧真的没动
//   JSHeapUsedSize —— 对照组，确认 JS 堆真的没动
//
// 判据：
//   layers 随切换单调增长 → 合成层泄漏，锁死 GPU+renderer 同涨
//   layers 恒定           → 排除合成层，转查 texture/SharedImage
//
// 用法: node layer-count-test.mjs [--port 9334] [--clicks 20] [--wait 800]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '20'))
const wait = Number(argOf('--wait', '800'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
if (!page) { console.error('no page'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})

let nextId = 1
const pending = new Map()
let layers = []
let layerEvents = 0

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return }
  if (m.method === 'LayerTree.layerTreeDidChange') {
    layerEvents += 1
    if (Array.isArray(m.params.layers)) layers = m.params.layers
  }
})

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

const metrics = async () => {
  const { metrics: list } = await send('Performance.getMetrics')
  const m = {}
  for (const x of list) m[x.name] = x.value
  return m
}

await send('LayerTree.enable')
await send('Performance.enable')
// 先动一下让合成器吐一次完整树
await evalJs('window.scrollBy(0, 1); window.scrollBy(0, -1); true')
await new Promise((r) => setTimeout(r, 600))

const SEL = 'aside button[data-slot="context-menu-trigger"]'
const n = await evalJs(`document.querySelectorAll('${SEL}').length`)
if (n < 2) { console.error('侧栏会话不足 2 个'); ws.close(); process.exit(3) }

/**
 * 全部层 vs 有面积内容的层。
 * 我们真正关心的是「有 backing 的层」—— 没有面积的层不占纹理。
 */
const splitLayers = () => {
  let withArea = 0
  let totalArea = 0
  for (const l of layers) {
    const w = l.width ?? 0
    const h = l.height ?? 0
    if (w > 0 && h > 0) { withArea += 1; totalArea += w * h }
  }
  return { withArea, totalAreaMB: (totalArea * 4) / 1048576 }
}

const pad = (s, w) => String(s).padEnd(w)
const padL = (s, w) => String(s).padStart(w)

console.log(`\n会话项 ${n} 个，切 ${clicks} 次\n`)
console.log(
  pad('轮', 4) + padL('layers', 8) + padL('withArea', 10) + padL('areaMB', 9) +
  padL('docs', 6) + padL('nodes', 7) + padL('listeners', 11) + padL('JSMB', 8) +
  padL('rendererMB', 12) + padL('gpuMB', 8)
)
console.log('-'.repeat(85))

const rows = []
for (let i = 0; i <= clicks; i++) {
  if (i > 0) {
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('${SEL}')]
      const el = items[${i} % items.length]
      if (el) el.click()
      return items.length
    })()`).catch(() => {})
    await new Promise((r) => setTimeout(r, wait))
  }

  const m = await metrics()
  const { withArea, totalAreaMB } = splitLayers()
  const tree = sampleTree(0)
  const rmb = tree.rows.find((x) => x.role === 'renderer')?.privMB ?? -1
  const gmb = tree.rows.find((x) => x.role === 'gpu')?.privMB ?? -1

  const row = {
    layers: layers.length,
    withArea,
    totalAreaMB,
    docs: m.Documents ?? -1,
    nodes: m.Nodes ?? -1,
    listeners: m.JSEventListeners ?? -1,
    jsMB: (m.JSHeapUsedSize ?? 0) / 1048576,
    rmb,
    gmb
  }
  rows.push(row)
  console.log(
    pad(i, 4) + padL(row.layers, 8) + padL(row.withArea, 10) + padL(row.totalAreaMB.toFixed(1), 9) +
    padL(row.docs, 6) + padL(row.nodes, 7) + padL(row.listeners, 11) + padL(row.jsMB.toFixed(1), 8) +
    padL(row.rmb.toFixed(1), 12) + padL(row.gmb.toFixed(1), 8)
  )
}

const f = rows[0]
const l = rows[rows.length - 1]
console.log('-'.repeat(85))
console.log(`层总数:   ${f.layers} → ${l.layers}（Δ ${l.layers - f.layers}）`)
console.log(`有面积层: ${f.withArea} → ${l.withArea}（Δ ${l.withArea - f.withArea}）`)
console.log(`层面积:   ${f.totalAreaMB.toFixed(1)} → ${l.totalAreaMB.toFixed(1)} MB`)
console.log(`DOM 节点: ${f.nodes} → ${l.nodes}（Δ ${l.nodes - f.nodes}）`)
console.log(`JS 堆:    ${f.jsMB.toFixed(1)} → ${l.jsMB.toFixed(1)} MB`)
console.log(`renderer: ${f.rmb.toFixed(1)} → ${l.rmb.toFixed(1)} MB（${((l.rmb - f.rmb) / clicks).toFixed(2)}/次）`)
console.log(`gpu:      ${f.gmb.toFixed(1)} → ${l.gmb.toFixed(1)} MB（${((l.gmb - f.gmb) / clicks).toFixed(2)}/次）`)
console.log(`layerTreeDidChange 事件数: ${layerEvents}`)

const grew = l.layers > f.layers + 1 || l.withArea > f.withArea + 1
console.log(grew ? '\n⚠️  层数量随切换增长 → 合成层泄漏（同时吃到 renderer tile 与 GPU 纹理）' : '\n✅ 层数量不随切换增长 → 排除合成层数量泄漏')
ws.close()
