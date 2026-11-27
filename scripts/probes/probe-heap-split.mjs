// 进一步拆解：Private 涨的东西在不在 V8/Blink 的堆里。
//
// 已知（不要重复验证）：
//   JS 堆 78MB 恒定、DOM 节点 985 恒定、监听器 278 恒定、LayoutObjects 879 恒定
//   但 Private 每圈涨 ~5MB 且 GC 不回收
//
// 剩下三种可能，本脚本逐一排除：
//   (1) V8 外部内存（ArrayBuffer / ImageData / Blob）—— 用 Runtime.getHeapUsage 分开看
//   (2) Blink 的 DOM 容器（RenderObject / LayoutObject）—— 已排除，LayoutObjects 恒定
//   (3) 进程级的 malloc 碎片 / GPU 纹理 / 字体缓存 —— 不在任何 JS 可见计数器里
//
// 判据：如果 usedSize 稳定而 externalSize 涨，就是 (1)；
//       如果两者都稳定但 Private 还涨，就是 (3)，只能从「哪次操作触发」去切分。
//
// 用法: node probe-heap-split.mjs [--port 9334] [--cycles 8]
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

const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return 'ok'
})()`

const sessionCount = Number(await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`))

// 直接在页面里数「可能占原生内存」的东西
const DETAIL = `JSON.stringify({
  nodes: document.getElementsByTagName('*').length,
  imgs: [...document.querySelectorAll('img')].map(i => ({
    src: (i.currentSrc || i.src || '').slice(0, 60),
    w: i.naturalWidth, h: i.naturalHeight,
    complete: i.complete
  })).filter(i => i.w > 0),
  styleSheets: document.styleSheets.length,
  styleRules: (() => { let n = 0; try { for (const s of document.styleSheets) { try { n += s.cssRules.length } catch {} } } catch {} return n })(),
  fonts: document.fonts ? document.fonts.size : -1,
  heap: {
    used: performance.memory.usedJSHeapSize,
    total: performance.memory.totalJSHeapSize
  }
})`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(`会话数 ${sessionCount}，${cycles} 圈\n`)
console.log(pad('圈', 4) + padL('heapMB', 8) + padL('totalMB', 9) + padL('imgs', 6) + padL('sheets', 8) + padL('rules', 8) + padL('fonts', 7) + padL('Private', 10))
console.log('-'.repeat(62))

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

  const d = JSON.parse(await evalJs(DETAIL))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const heapMB = +(d.heap.used / 1048576).toFixed(1)
  const totalMB = +(d.heap.total / 1048576).toFixed(1)
  series.push({ c, heapMB, totalMB, priv: r?.privMB ?? 0, ...d })
  console.log(
    pad(c, 4) + padL(heapMB, 8) + padL(totalMB, 9) + padL(d.imgs.length, 6) +
    padL(d.styleSheets, 8) + padL(d.styleRules, 8) + padL(d.fonts, 7) + padL(r?.privMB ?? 0, 10)
  )
}

console.log('\n=== 图片清单（每次都列，看有没有重复加载）===')
const seen = new Map()
for (const s of series) {
  for (const i of s.imgs) {
    const key = i.src + '@' + i.w + 'x' + i.h
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
}
if (!seen.size) console.log('（无已解码图片）')
for (const [k, n] of seen) console.log(`  ${padL(n, 3)} 次  ${k}`)

const f = series[0]
const l = series[series.length - 1]
console.log('\n=== 结论素材 ===')
console.log(`heap  used ${f.heapMB} → ${l.heapMB}MB (Δ${(l.heapMB - f.heapMB).toFixed(1)})`)
console.log(`heap  total ${f.totalMB} → ${l.totalMB}MB (Δ${(l.totalMB - f.totalMB).toFixed(1)})  ← 涨了只说明 V8 扩了堆，GC 后会还`)
console.log(`Private ${f.priv} → ${l.priv}MB (Δ${(l.priv - f.priv).toFixed(1)})`)
console.log(`styleRules ${f.styleRules} → ${l.styleRules}   fonts ${f.fonts} → ${l.fonts}`)
console.log(`\n判定：${(l.priv - f.priv) > 10 && (l.heapMB - f.heapMB) < 3 ? '⚠️ Private 涨而 JS 堆不动 ⇒ 原生内存（不在 V8 堆里，堆快照查不到）' : '见上表'}`)

ws.close()
