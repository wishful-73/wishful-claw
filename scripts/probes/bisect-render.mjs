// T-089 最终分治：把「渲染层」按层级逐层摘掉，看泄漏在哪个阶段产生。
//
// 已排除（别重复）：
//   - V8 堆恒定（79~83MB），不是 JS 对象存活
//   - 纯 DOM 建删、IPC 小/大载荷、backdrop-filter 主因（只占两成）
//   - ResizeObserver 存活仅 +1、事件监听净减、Image/Worker/WebSocket 零新建
//   - 未平台化：36 次点击线性涨 43.6MB（1.21MB/次）
//   - **关键现象**：反复回到「同一个」会话（内容完全一致）仍然每次 +4MB
//     ⇒ 内容相同的重复渲染也要分配，排除字形缓存、图片缓存这类按内容去重的缓存
//
// 本轮：同一操作序列，只改变消息区的渲染阶段。
//   baseline   原样
//   hidden     visibility:hidden  → 跳过绘制(paint)，保留布局(layout)
//   nodisplay  display:none       → 布局和绘制全跳过
//   notiles    强制 will-change:auto、去掉 transform/filter → 抑制合成层与分块(tiling)
//   noscroll   消息区不滚动（scrollTop 固定），排除滚动驱动的光栅化
//
// 判据：
//   nodisplay 仍漏 ⇒ 与渲染无关，是 JS/桥接侧的原生缓冲
//   nodisplay 不漏、hidden 仍漏 ⇒ 布局(layout)阶段产生
//   hidden 不漏 ⇒ 绘制/光栅化(tiling)产生
//
// 用法: node bisect-render.mjs --mode nodisplay --cycles 10
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'baseline')
const cycles = Number(argOf('--cycles', '10'))
const wait = Number(argOf('--wait', '1300'))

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
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result.value
}

// 装一个「消息区」定位器：从 data-message-content 往上找最近的可滚动祖先
const LOCATE = `(() => {
  const probe = document.querySelector('[data-message-content]')
  if (!probe) return null
  let el = probe
  while (el && el !== document.body) {
    const cs = getComputedStyle(el)
    if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 8) {
      el.setAttribute('data-iso-target', '1')
      return { h: el.scrollHeight, ch: el.clientHeight, cls: (el.className || '').slice(0, 60) }
    }
    el = el.parentElement
  }
  // 找不到就退回消息内容的直接父级
  const p = probe.parentElement
  if (p) { p.setAttribute('data-iso-target', '1'); return { h: p.scrollHeight, ch: p.clientHeight, cls: (p.className || '').slice(0, 60) } }
  return null
})()`

const info = await evalJs(LOCATE)
console.log('消息区：' + (info ? `scrollHeight=${info.h} client=${info.ch} class="${info.cls}"` : '未找到'))

const APPLY = {
  baseline: '',
  hidden: `[data-iso-target]{visibility:hidden!important}`,
  nodisplay: `[data-iso-target]{display:none!important}`,
  notiles: `*{will-change:auto!important; transform:none!important; filter:none!important; contain:none!important}`,
  noscroll: ''
}
const css = APPLY[mode] ?? ''
if (css) {
  await evalJs(`(() => {
    document.getElementById('__bis_css__')?.remove()
    const s = document.createElement('style')
    s.id = '__bis_css__'
    s.textContent = ${JSON.stringify(css)}
    document.head.appendChild(s)
    return 'css=' + document.getElementById('__bis_css__').textContent.length
  })()`).then((v) => console.log('注入：' + v))
}

const N = await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`)
if (N < 2) { console.error('侧栏会话不足 2 个'); process.exit(3) }
console.log(`侧栏 ${N} 个会话，${cycles} 圈\n`)

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  ${mode === 'noscroll' ? `const t = document.querySelector('[data-iso-target]'); if (t) t.scrollTop = 0;` : ''}
  return 1
})()`)

const SAMPLER = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize/1048576),
  nodes: document.getElementsByTagName('*').length,
  st: (() => { const t = document.querySelector('[data-iso-target]'); return t ? Math.round(t.scrollTop) : -1 })()
})`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1300))

const readPriv = () => sampleTree(0).rows.find((x) => x.role === 'renderer')?.privMB ?? 0

const series = []
{
  const s = JSON.parse(await evalJs(SAMPLER))
  series.push({ n: 0, priv: readPriv(), ...s })
  console.log(pad('圈', 4) + padL('点', 5) + padL('节点', 7) + padL('heap', 7) + padL('scrollTop', 10) + padL('Private', 10) + padL('Δ', 7))
  console.log('-'.repeat(50))
  console.log(pad(0, 4) + padL(0, 5) + padL(s.nodes, 7) + padL(s.heap, 7) + padL(s.st, 10) + padL(series[0].priv.toFixed(1), 10) + padL('-', 7))
}

let cur = 1 % N
let clicks = 0
for (let c = 1; c <= cycles; c++) {
  await clickI(cur); cur = (cur + 1) % N; clicks++
  await new Promise((r) => setTimeout(r, wait))
  await clickI(cur); cur = (cur + 1) % N; clicks++
  await new Promise((r) => setTimeout(r, wait))
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))

  const s = JSON.parse(await evalJs(SAMPLER))
  const priv = readPriv()
  const prev = series[series.length - 1]
  series.push({ n: c, priv, ...s })
  console.log(
    pad(c, 4) + padL(clicks, 5) + padL(s.nodes, 7) + padL(s.heap, 7) + padL(s.st, 10) +
    padL(priv.toFixed(1), 10) + padL((priv - prev.priv).toFixed(2), 7)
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
const sl = slopeOf(half.map((p) => p.priv))
const total = series[series.length - 1].priv - series[0].priv
console.log(`\n[${mode}] 总增 ${total.toFixed(1)} MB / ${clicks} 次点击 = ${(total / clicks).toFixed(2)} MB/次`)
console.log(`          半段斜率 ${sl.toFixed(2)} MB/圈  ⇒ ${total / clicks > 0.5 ? '⚠️ 仍在漏' : '✅ 已阻断'}`)

if (css || mode === 'noscroll') {
  await evalJs(`(() => {
    document.getElementById('__bis_css__')?.remove()
    document.querySelectorAll('[data-iso-target]').forEach((e) => e.removeAttribute('data-iso-target'))
    return 'cleaned'
  })()`).then((v) => console.log('清理：' + v))
}
ws.close()
