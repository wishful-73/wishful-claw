// T-089 决定性对照：只拉数据、不渲染，看泄漏是否来自「大会话载荷」。
//
// 为什么必须重做（上一轮的漏洞）：
//   ipc-payload-test --mode large 测的是 messages=16 的小会话，载荷只有几十 KB，
//   和真实切换里那个 46 轮会话（DOM 1835 节点）差两个数量级 —— 那个对照**无效**。
//
// 已知：
//   - nodisplay（消息区 display:none，布局+绘制全跳过）仍漏 0.99MB/次
//   - backingStorage 全程平坦 27.13MB、DOM nodes/listeners 恒定
//   - 未平台化：60 次仍 1.22MB/次
//   ⇒ 泄漏不在渲染，在「切换会话要加载的数据」这条链上
//
// 本实验把载荷单独拿出来：同一会话反复拉 N 次，完全不碰 DOM/store。
//   small  只拉 db/sessions-list（36 条会话元数据）
//   big    只拉「消息最多的那个会话」的 db/messages-list
//
// 判据：
//   big 线性涨、small 不涨 ⇒ 载荷大小直接决定泄漏 ⇒ 壳侧序列化/base64/MessagePack 解码链
//   big 不涨             ⇒ 数据链路无罪，是 React 渲染或 store 侧
//
// 用法: node big-payload-test.mjs --mode big --rounds 12
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'big')
const rounds = Number(argOf('--rounds', '12'))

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
    setTimeout(() => reject(new Error('timeout ' + method)), 180000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

await evalJs(`(async () => {
  const ipc = await import(/* @vite-ignore */ '/src/lib/ipc/ipc-client.ts')
  window.__ipc = ipc.ipcClient
  return 'ok'
})()`)

// 找出消息最多的会话：对每个会话数一次（一次性，不进测量循环）
const biggest = await evalJs(`(async () => {
  const rows = await window.__ipc.invoke('db/sessions-list', {})
  const list = Array.isArray(rows) ? rows : (rows?.sessions ?? [])
  let best = null
  for (const s of list.slice(0, 12)) {
    const id = s.id ?? s.sessionId
    if (!id) continue
    try {
      const msgs = await window.__ipc.invoke('db/messages-list', { sessionId: id })
      const arr = Array.isArray(msgs) ? msgs : (msgs?.messages ?? [])
      const bytes = JSON.stringify(arr).length
      if (!best || bytes > best.bytes) best = { id, count: arr.length, bytes }
    } catch (e) {}
  }
  return best
})()`)

if (!biggest) { console.error('没找到可用会话'); process.exit(3) }
console.log(`最大会话：${biggest.id}  消息 ${biggest.count} 条  约 ${(biggest.bytes / 1048576).toFixed(2)} MB JSON\n`)

const ACT = {
  small: `(async () => { await window.__ipc.invoke('db/sessions-list', {}); return 'ok' })()`,
  big: `(async () => { await window.__ipc.invoke('db/messages-list', { sessionId: ${JSON.stringify(biggest.id)} }); return 'ok' })()`
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(pad('轮', 4) + padL('heap', 7) + padL('backing', 9) + padL('renderer', 10) + padL('Δ', 8) + padL('gpu', 8))
console.log('-'.repeat(46))

const series = []
for (let i = 0; i <= rounds; i++) {
  if (i > 0) {
    try {
      await evalJs(ACT[mode])
    } catch (e) {
      console.log('  调用失败：' + e.message.slice(0, 60))
    }
    await new Promise((r) => setTimeout(r, 900))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))

  let backing = -1
  try {
    const h = await send('Runtime.getHeapUsage')
    backing = (h.backingStorageSize ?? 0) / 1048576
  } catch {}
  const heap = await evalJs('Math.round(performance.memory.usedJSHeapSize/1048576)')
  const tree = sampleTree(0)
  const priv = tree.rows.find((x) => x.role === 'renderer')?.privMB ?? 0
  const gpu = tree.rows.find((x) => x.role === 'gpu')?.privMB ?? 0
  const prev = series[series.length - 1]
  series.push({ priv, gpu })
  console.log(
    pad(i, 4) + padL(heap, 7) + padL(backing >= 0 ? backing.toFixed(2) : '-', 9) +
    padL(priv.toFixed(1), 10) + padL(prev ? (priv - prev.priv).toFixed(2) : '-', 8) + padL(gpu.toFixed(1), 8)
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
const half = series.slice(Math.floor(series.length / 2))
const s = slopeOf(half.map((p) => p.priv))
const total = series[series.length - 1].priv - series[0].priv
console.log(`\n[${mode}] 总增 ${total.toFixed(1)} MB / ${rounds} 次 = ${(total / rounds).toFixed(2)} MB/次`)
console.log(`        半段斜率 ${s.toFixed(2)} MB/次`)
console.log(`        ⇒ ${s > 0.5 ? '⚠️ 载荷越大漏越多 = 数据链路' : '✅ 数据链路无罪 = 渲染/store 侧'}`)
ws.close()
