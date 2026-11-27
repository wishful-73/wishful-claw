// 排除「测量工具自身干扰」：注入自跑脚本，断开 CDP，外部采样。
//
// 为什么必须先做这一步：
//   到目前为止所有结论都建立在「CDP 连接 + 每轮 HeapProfiler.collectGarbage
//   + Performance.getMetrics」之上。这套东西本身会在渲染进程里留东西
//   （调试器会话、devtools agent、heap profiler 的 metadata）。
//   如果泄漏是我自己测出来的，那后面所有归因都是错的。
//
// 设计：
//   1. 通过 CDP 注入一个 setInterval，每 2 秒点下一条会话，计数写到 window.__n
//   2. 断开 CDP（ws.close），不再有任何调试通道
//   3. 用 PowerShell 每 10 秒采样 renderer 的 Private，共 N 次
//   4. 重连 CDP 读 window.__n，对照「涨了多少 / 点了几次」
//
// 判据：
//   Private 涨幅 ≈ __n × 1.5MB  => 真泄漏，与 CDP 无关
//   Private 基本不动             => 之前的数字是 CDP 造成的假象
//
// 用法: node cdp-free-test.mjs [--port 9334] [--minutes 4] [--interval 2000]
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
const minutes = Number(argOf('--minutes', '4'))
const interval = Number(argOf('--interval', '2000'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

async function connect() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  const page = targets.find((t) => t.type === 'page')
  if (!page) throw new Error('no page')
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
      setTimeout(() => reject(new Error('timeout ' + method)), 30000)
    })
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 160))
    return r.result.value
  }
  return { ws, send, evalJs }
}

function rendererPrivate() {
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  return r ? r.privMB : 0
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

// ── 1. 注入自跑循环 ──
const c1 = await connect()
const beforePrivate = rendererPrivate()
console.log(`注入前 renderer Private = ${beforePrivate} MB`)

await c1.evalJs(`(() => {
  if (window.__cycTimer) clearInterval(window.__cycTimer)
  window.__cycN = 0
  window.__cycTimer = setInterval(() => {
    const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
    if (!items.length) return
    const i = (window.__cycI = ((window.__cycI ?? 0) + 1) % items.length)
    items[i].click()
    window.__cycN++
  }, ${interval})
  return 'armed'
})()`)

// 记录起点，然后**彻底断开**
c1.ws.close()
console.log('CDP 已断开，页面内自跑中。接下来 0 个调试通道存在。\n')

// ── 2. 外部采样 ──
const samples = [{ t: 0, priv: beforePrivate }]
const tickMs = 10000
const total = Math.floor((minutes * 60000) / tickMs)
console.log(pad('分钟', 8) + padL('Private', 10) + padL('Δ起点', 9))
console.log('-'.repeat(30))

for (let k = 1; k <= total; k++) {
  await new Promise((r) => setTimeout(r, tickMs))
  const p = rendererPrivate()
  samples.push({ t: k, priv: p })
  if (k % 3 === 0 || k === total) {
    console.log(pad(((k * tickMs) / 60000).toFixed(1), 8) + padL(p, 10) + padL((p - beforePrivate).toFixed(1), 9))
  }
}

// ── 3. 重连读点击次数 ──
const c2 = await connect()
const clicks = Number(await c2.evalJs(`window.__cycN ?? -1`))
await c2.evalJs(`(() => { if (window.__cycTimer) clearInterval(window.__cycTimer); window.__cycTimer = null; return 'stopped' })()`)
c2.ws.close()

const afterPrivate = samples[samples.length - 1].priv
const delta = afterPrivate - beforePrivate
const perClick = clicks > 0 ? delta / clicks : 0

console.log(`\n=== 结论 ===`)
console.log(`无调试通道期间共切换 ${clicks} 次会话`)
console.log(`renderer Private ${beforePrivate} → ${afterPrivate} MB  (Δ${delta.toFixed(1)})`)
console.log(`折合 ${perClick.toFixed(2)} MB / 次切换`)
console.log(perClick > 0.8
  ? `\n⚠️ 真泄漏：与 CDP 无关，每次切换固定漏 ${perClick.toFixed(2)}MB`
  : `\n✅ 之前涨的可能是 CDP 测量工具造成，需要重做方法`)
