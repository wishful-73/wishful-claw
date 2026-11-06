// T-089 分区隔离实验：逐项关掉可疑渲染子系统，看切会话斜率是否下降。
//
// 已确认（不要重复测）：
//   - 每次真实切会话 +1.2~1.9MB 原生内存，GC 不回收，与 CDP 无关
//   - 纯 DOM 建删（可见区/可滚动/屏幕外）不漏
//   - ipc 小载荷 db/sessions-list 不漏；大载荷 db/messages-list 也不漏
//   - 载荷大小、切换密度都无关 ⇒ 按「切换次数」累积
//
// 本轮：同一操作序列（点侧栏第 1 项 ↔ 当前项），只改变 CSS 环境。
//   baseline   原样
//   noblur     backdrop-filter 全杀（合成层的主要来源）
//   noimg      img/svg 不渲染（排除图像解码缓存）
//   noanim     transition/animation 全杀
//   noall      三者全杀
//
// 用法: node isolate-css.mjs --mode noblur --cycles 10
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
const wait = Number(argOf('--wait', '1500'))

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

const CSS = {
  baseline: '',
  noblur: '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}',
  noimg: 'img,svg{visibility:hidden!important;} img{content:none!important;}',
  noanim: '*,*::before,*::after{transition:none!important;animation:none!important;}',
  noall:
    '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}' +
    'img,svg{visibility:hidden!important;} img{content:none!important;}' +
    '*,*::before,*::after{transition:none!important;animation:none!important;}'
}
const css = CSS[mode] ?? ''
if (css) {
  await evalJs(`(() => {
    const s = document.createElement('style')
    s.id = '__iso_css__'
    s.textContent = ${JSON.stringify(css)}
    document.head.appendChild(s)
    return document.getElementById('__iso_css__') ? 'injected' : 'fail'
  })()`).then((v) => console.log('CSS 注入：' + v))
}

// 侧栏会话项：点第 0 项再点回第 1 项，形成一次完整切换循环
const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return 'ok'
})()`

const SAMPLER = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize/1048576),
  nodes: document.getElementsByTagName('*').length,
  imgs: document.querySelectorAll('img').length
})`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1200))

console.log(`\n模式 ${mode}，${cycles} 圈（每圈 2 次点击）\n`)
console.log(pad('圈', 4) + padL('heap', 7) + padL('nodes', 8) + padL('imgs', 6) + padL('Private', 10) + padL('Δ', 7))
console.log('-'.repeat(42))

const series = []
for (let c = 0; c <= cycles; c++) {
  if (c > 0) {
    await evalJs(clickNth(0))
    await new Promise((r) => setTimeout(r, wait))
    await evalJs(clickNth(1))
    await new Promise((r) => setTimeout(r, wait))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 1000))

  const s = JSON.parse(await evalJs(SAMPLER))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const priv = r?.privMB ?? 0
  const delta = series.length ? priv - series[series.length - 1].priv : 0
  series.push({ c, priv })
  console.log(pad(c, 4) + padL(s.heap, 7) + padL(s.nodes, 8) + padL(s.imgs, 6) + padL(priv, 10) + padL(delta.toFixed(1), 7))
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
console.log(`\n[${mode}] 斜率 ${s.toFixed(2)} MB/圈  (${(s / 2).toFixed(2)} MB/次点击)`)

if (css) {
  await evalJs(`(() => { document.getElementById('__iso_css__')?.remove(); return 'cleaned' })()`)
    .then((v) => console.log('CSS 已清除：' + v))
}
ws.close()
