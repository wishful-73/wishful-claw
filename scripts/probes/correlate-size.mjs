// T-089 关键判定：泄漏量是否与「渲染内容量」成正比？是否平台化？
//
// 已确认（别重复）：
//   - 每次切会话 +1.2~1.9MB 原生内存，GC 不回收，与 CDP 无关
//   - ipc 小载荷/大载荷经 ipcClient 都不漏
//   - 纯 DOM 建删不漏
//   - 杀 backdrop-filter 只降两成（2.75→2.15），不是主因
//
// 本轮两个判据：
//   1) 正比性：每次点击后记录 DOM 节点数 + Private 增量。若增量与节点数无关（恒定），
//      则是「每次切换的固定开销」；若显著正相关（大会话漏得多），则是渲染/光栅化。
//   2) 平台性：跑满 40 次点击。线性 = 真泄漏；收敛 = 分配器隔离区/缓存，不算泄漏。
//
// 用法: node correlate-size.mjs [--port 9334] [--clicks 40] [--wait 1200]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '40'))
const wait = Number(argOf('--wait', '1200'))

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

const N = await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`)
if (N < 2) { console.error('侧栏会话不足 2 个，无法切换（当前 ' + N + '）'); process.exit(3) }
console.log(`侧栏会话 ${N} 个，计划 ${clicks} 次点击（轮转 0..${N - 1}）\n`)

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  return document.getElementsByTagName('*').length
})()`)

const SAMPLER = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize/1048576),
  nodes: document.getElementsByTagName('*').length
})`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1500))

console.log(pad('次', 4) + padL('节点', 7) + padL('heap', 7) + padL('Private', 10) + padL('Δ', 7) + padL('Δ/节点', 10))
console.log('-'.repeat(48))

const series = []
// 先记基线
{
  const s = JSON.parse(await evalJs(SAMPLER))
  const r = sampleTree(0).rows.find((x) => x.role === 'renderer')
  series.push({ i: 0, nodes: s.nodes, heap: s.heap, priv: r?.privMB ?? 0, delta: 0 })
  console.log(pad(0, 4) + padL(s.nodes, 7) + padL(s.heap, 7) + padL(series[0].priv, 10) + padL('-', 7) + padL('-', 10))
}

let cur = 1 % N
for (let k = 1; k <= clicks; k++) {
  await clickI(cur)
  cur = (cur + 1) % N
  await new Promise((r) => setTimeout(r, wait))
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 800))

  const s = JSON.parse(await evalJs(SAMPLER))
  const r = sampleTree(0).rows.find((x) => x.role === 'renderer')
  const priv = r?.privMB ?? 0
  const prev = series[series.length - 1]
  const delta = priv - prev.priv
  const perNode = s.nodes > 0 ? (delta * 1024) / s.nodes : 0
  series.push({ i: k, nodes: s.nodes, heap: s.heap, priv, delta })
  console.log(
    pad(k, 4) + padL(s.nodes, 7) + padL(s.heap, 7) + padL(priv.toFixed(1), 10) +
    padL(delta.toFixed(2), 7) + padL(perNode.toFixed(2), 10)
  )
}

function slopeOf(vals) {
  const n = vals.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = vals.reduce((a, b) => a + b, 0) / n
  let num = 0, den = 0
  for (let i = 0; i < n; i++) { num += (i - mx) * (vals[i] - my); den += (i - mx) ** 2 }
  return den ? num / den : 0
}

const pts = series.slice(1)
const thirds = [
  { name: '前 1/3', arr: pts.slice(0, Math.floor(pts.length / 3)) },
  { name: '中 1/3', arr: pts.slice(Math.floor(pts.length / 3), Math.floor((pts.length * 2) / 3)) },
  { name: '后 1/3', arr: pts.slice(Math.floor((pts.length * 2) / 3)) }
]

console.log('\n=== 分段斜率（平台化判定）===')
const segSlopes = thirds.map((t) => {
  const s = slopeOf(t.arr.map((p) => p.priv))
  console.log(`  ${t.name}: ${s.toFixed(2)} MB/次`)
  return s
})

// 正比性：节点数 与 单次增量 的相关系数
const xs = pts.map((p) => p.nodes)
const ys = pts.map((p) => p.delta)
const mx = xs.reduce((a, b) => a + b, 0) / xs.length
const my = ys.reduce((a, b) => a + b, 0) / ys.length
let cov = 0, vx = 0, vy = 0
for (let i = 0; i < xs.length; i++) { cov += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; vy += (ys[i] - my) ** 2 }
const corr = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0

const total = series[series.length - 1].priv - series[0].priv
const avg = total / clicks

console.log('\n=== 结论 ===')
console.log(`  总增量 ${total.toFixed(1)} MB / ${clicks} 次 = ${avg.toFixed(2)} MB/次`)
console.log(`  节点数 vs 增量 相关系数 r = ${corr.toFixed(2)}  (|r|<0.3 视为与内容无关)`)
console.log(`  分段斜率 前→后: ${segSlopes.map((v) => v.toFixed(2)).join(' → ')}`)
const declining = segSlopes[2] < segSlopes[0] * 0.5
console.log(`  ${declining ? '⚠️ 后段明显变缓 → 疑似平台化' : '❌ 未平台化 → 线性真泄漏'}`)
console.log(`  ${Math.abs(corr) < 0.3 ? '每次切换固定开销' : '与渲染内容量相关'}`)
ws.close()
