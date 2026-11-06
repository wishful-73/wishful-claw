// 最小复现：不碰应用代码，直接用纯 DOM 反复创建/销毁「可滚动 + 高内容」容器，
// 看 Private 会不会涨。目的是判定这个泄漏是「本应用代码引起」还是「WebView2 通病」。
//
// 背景：
//   已知切换会话 => Private 每圈 +5MB，而 JS 堆 / DOM 节点 / 监听器 / LayoutObject 全不变。
//   要是纯 DOM 操作就能复现，那问题在 Chromium 合成器，不在我们的 React 代码，
//   修法完全不同（调 WebView2 参数 vs 改组件）。
//
// 用法: node repro-minimal.mjs [--port 9334] [--mode scroll|nodes|plain] [--rounds 10]
//   scroll  反复挂载/卸载 3000px 高、overflow-y:auto 的容器（模拟消息列表）
//   nodes   反复挂载/卸载 1000 个普通 div（不滚动）
//   plain   反复改写一段文本（最小 DOM 改动，对照）
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'scroll')
const rounds = Number(argOf('--rounds', '10'))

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

// 挂在一个固定的宿主上，避免影响应用布局；挂完立刻卸载，只留下合成器侧的痕迹
const HOST = `(() => {
  let h = document.getElementById('__repro_host')
  if (!h) {
    h = document.createElement('div')
    h.id = '__repro_host'
    h.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;height:600px;'
    document.body.appendChild(h)
  }
  return h
})()`

const ACTIONS = {
  // 模拟消息列表：可滚动容器 + 大量子节点，反复创建销毁
  scroll: `(() => {
    const h = ${HOST}
    h.innerHTML = ''
    const sc = document.createElement('div')
    sc.style.cssText = 'overflow-y:auto;height:600px;width:800px;'
    for (let i = 0; i < 60; i++) {
      const d = document.createElement('div')
      d.textContent = 'line ' + i + ' ' + 'x'.repeat(120)
      d.style.cssText = 'height:70px;'
      sc.appendChild(d)
    }
    h.appendChild(sc)
    sc.scrollTop = 3000
    return sc.scrollHeight
  })()`,
  // 只堆节点，不滚动
  nodes: `(() => {
    const h = ${HOST}
    h.innerHTML = ''
    for (let i = 0; i < 600; i++) {
      const d = document.createElement('div')
      d.textContent = 'n' + i
      h.appendChild(d)
    }
    return 600
  })()`,
  // 最小改动对照
  plain: `(() => {
    const h = ${HOST}
    h.textContent = 'x'.repeat(5000)
    return 5000
  })()`
}

const CLEAN = `(() => {
  const h = document.getElementById('__repro_host')
  if (h) h.innerHTML = ''
  return 'cleaned'
})()`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(`模式 ${mode}，${rounds} 轮（每轮挂载→卸载→GC→读数）\n`)
console.log(pad('轮', 4) + padL('heap', 7) + padL('nodes', 7) + padL('LayoutObj', 11) + padL('rendererPriv', 14) + padL('delta', 8))
console.log('-'.repeat(52))

const series = []
for (let i = 0; i <= rounds; i++) {
  if (i > 0) {
    await evalJs(ACTIONS[mode])
    await new Promise((r) => setTimeout(r, 400))
    await evalJs(CLEAN)
    await new Promise((r) => setTimeout(r, 400))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 1000))

  const { metrics } = await send('Performance.getMetrics')
  const pick = (n) => metrics.find((m) => m.name === n)?.value ?? -1
  const heap = +(pick('JSHeapUsedSize') / 1048576).toFixed(1)
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const priv = r?.privMB ?? 0
  const delta = series.length ? priv - series[series.length - 1].priv : 0
  series.push({ i, heap, nodes: pick('Nodes'), layout: pick('LayoutObjects'), priv })
  console.log(
    pad(i, 4) + padL(heap, 7) + padL(pick('Nodes'), 7) + padL(pick('LayoutObjects'), 11) +
    padL(priv, 14) + padL(delta.toFixed(1), 8)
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
console.log(`\n后半段斜率 ${s.toFixed(2)} MB/轮`)
console.log(s > 1.5
  ? `⚠️ 纯 DOM 就能复现（${mode} 模式）⇒ 不是应用代码问题，是 WebView2/Chromium 侧`
  : `✅ 纯 DOM 复现不出来（${mode} 模式）⇒ 问题在本应用的某条代码路径`)

ws.close()
