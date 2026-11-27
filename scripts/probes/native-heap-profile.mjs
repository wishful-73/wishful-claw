// T-089 决定性实验：renderer 每切一次会话 +1.26 MB，但 JS 堆/DOM/层/worker 全恒定。
//
// ## 为什么用这个手段
//
// trend-test 60 轮已经把结论坐实：renderer 真泄漏（R²=0.623，同相位 +5.62 MB/周期），
// 而 gpu 是平的（R²=0.088）。同时以下全部已实测恒定：
//   - JSHeapUsedSize 47~79 MB 来回摆，末值与首值同水位 → V8 堆不持有
//   - DOM 节点数、JSEventListeners、Documents 恒定
//   - 合成层数量恒定（19→62→10→18 四周期循环，无漂移）
//   - worker Private 30.5→29.2 MB（负增长）
//   - worker/session-cache 恒为 0
//
// 那么这块内存只可能在 **Chromium 原生分配器**里（PartitionAlloc / Blink Oilpan）。
// Oilpan 的 DOM 对象既不进 V8 堆，也不被 JSHeapUsedSize 统计 ——
// 这正好解释「JS 堆不涨、原生内存涨」。
//
// CDP `Memory` 域的采样器**同时采原生分配**（含 PartitionAlloc / Oilpan），
// 且带调用栈。它是唯一能直接指到「哪段代码在分配」而不靠猜的手段。
//
// ## 判据
//   - 采样前后 top 分配点的 size 增量和切换次数成正比 → 该点即泄漏来源
//   - 对照：同时在采样窗口内不做切换（纯 idle）再采一次，确认增量来自切换本身
//
// 用法: node native-heap-profile.mjs [--port 9334] [--clicks 30] [--wait 700] [--top 25]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '30'))
const wait = Number(argOf('--wait', '700'))
const topN = Number(argOf('--top', '25'))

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
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 300000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

const SEL = 'aside button[data-slot="context-menu-trigger"]'
const nSessions = await evalJs(`document.querySelectorAll('${SEL}').length`)
if (nSessions < 2) { console.error('侧栏会话不足 2 个'); ws.close(); process.exit(3) }

const clickOnce = async (i) => {
  await evalJs(`(() => {
    const items = [...document.querySelectorAll('${SEL}')]
    const el = items[${i} % items.length]
    if (el) el.click()
    return items.length
  })()`).catch(() => {})
  await new Promise((r) => setTimeout(r, wait))
}

const privMB = () => sampleTree(0).rows.find((x) => x.role === 'renderer')?.privMB ?? 0

/** 采一次完整分配剖面，归一化成 Map<栈指纹, {size, total, stack}> */
async function profile() {
  const { profile: p } = await send('Memory.getSamplingProfile')
  const map = new Map()
  for (const s of p.samples ?? []) {
    // stack 是「最内层到最外层」的函数名数组；最内层前 6 层足够定位
    const key = (s.stack ?? []).slice(0, 6).join(' ← ')
    const prev = map.get(key)
    if (prev) { prev.size += s.size; prev.total += s.total }
    else map.set(key, { size: s.size, total: s.total, stack: s.stack ?? [] })
  }
  return map
}

const fMB = (b) => (b / 1048576).toFixed(2)
const pad = (s, w) => String(s).padEnd(w)
const padL = (s, w) => String(s).padStart(w)

// ---------------------------------------------------------------- 基线窗口
console.log(`会话 ${nSessions} 个。\n[窗口 A] 纯 idle 对照 —— 不切换，只等`)
await send('Memory.startSampling', { samplingInterval: 16384 })
const r0 = privMB()
await new Promise((r) => setTimeout(r, wait * 20))
const profileA = await profile()
const r1 = privMB()
await send('Memory.stopSampling')
console.log(`  renderer ${r0.toFixed(1)} → ${r1.toFixed(1)} MB（Δ ${(r1 - r0).toFixed(1)}）`)

const sumA = [...profileA.values()].reduce((a, b) => a + b.total, 0)

// ---------------------------------------------------------------- 切换窗口
console.log(`\n[窗口 B] 切 ${clicks} 次会话`)
await send('Memory.startSampling', { samplingInterval: 16384 })
const s0 = privMB()
for (let i = 1; i <= clicks; i++) {
  await clickOnce(i)
  if (i % 10 === 0) process.stdout.write(`  已切 ${i} 次，renderer ${privMB().toFixed(1)} MB\n`)
}
const profileB = await profile()
const s1 = privMB()
await send('Memory.stopSampling')
console.log(`  renderer ${s0.toFixed(1)} → ${s1.toFixed(1)} MB（Δ ${(s1 - s0).toFixed(1)}，${((s1 - s0) / clicks).toFixed(2)} MB/次）`)

const sumB = [...profileB.values()].reduce((a, b) => a + b.total, 0)
console.log(`  采样总量：A ${fMB(sumA)} MB → B ${fMB(sumB)} MB（Δ ${fMB(sumB - sumA)} MB）`)

// ---------------------------------------------------------------- 差值排序
const keys = new Set([...profileA.keys(), ...profileB.keys()])
const deltas = [...keys].map((k) => {
  const a = profileA.get(k)?.total ?? 0
  const b = profileB.get(k)?.total ?? 0
  const sample = profileB.get(k) ?? profileA.get(k)
  return { key: k, a, b, delta: b - a, stack: sample.stack }
}).filter((d) => d.delta > 0).sort((x, y) => y.delta - x.delta)

console.log(`\n${'='.repeat(96)}`)
console.log(`窗口 B 相对窗口 A 的增量分配点 —— top ${topN}（正 Δ 表示切换才分配的）`)
console.log('='.repeat(96))
console.log(pad('#', 4) + padL('ΔMB', 10) + padL('B总MB', 10) + padL('每切ΔKB', 11) + '  最内层栈帧')
console.log('-'.repeat(96))

deltas.slice(0, topN).forEach((d, idx) => {
  const perClickKB = (d.delta / clicks) / 1024
  console.log(
    pad(idx + 1, 4) + padL(fMB(d.delta), 10) + padL(fMB(d.b), 10) + padL(perClickKB.toFixed(1), 11) +
    '  ' + d.key.slice(0, 150)
  )
})

const totalDelta = deltas.reduce((a, b) => a + b.delta, 0)
console.log('-'.repeat(96))
console.log(`全部正 Δ 合计：${fMB(totalDelta)} MB（${(totalDelta / clicks / 1024).toFixed(1)} KB/次）`)
console.log(`实测 renderer 增量：${(s1 - s0).toFixed(1)} MB（${((s1 - s0) / clicks * 1024).toFixed(1)} KB/次）`)

// 增量最大的那个栈完整打出来
if (deltas[0]) {
  console.log(`\n${'='.repeat(96)}`)
  console.log(`最大增量点的完整调用栈（${fMB(deltas[0].delta)} MB）`)
  console.log('='.repeat(96))
  deltas[0].stack.forEach((f, i) => console.log(`${String(i).padStart(3)}  ${f}`))
}

ws.close()
