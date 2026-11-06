// T-089 定向定位：给「会持有原生资源」的浏览器 API 打补丁，统计净增长。
//
// 已经排除的（别重复）：
//   - V8 堆恒定（82MB）⇒ 不是 JS 对象存活问题
//   - 纯 DOM 建删不漏
//   - IPC 编码/载荷不漏
//   - backdrop-filter 只占两成
//   - 未平台化，1.21MB/次，r=0.50 与内容量相关
//
// 本轮逻辑：
//   原生内存泄漏、JS 堆不涨 ⇒ 泄漏的句柄被 **native 侧**持有，JS 侧只剩一个薄引用（甚至没有）。
//   这类资源的典型来源就是浏览器对象：ResizeObserver / IntersectionObserver / MutationObserver
//   / 事件监听 / 定时器 / Image 解码 / Canvas / Worker。
//  打补丁后统计「创建 - 销毁」，净增长的那一项就是元凶。
//
// 用法: node observer-counter.mjs [--port 9334] [--cycles 12] [--wait 1200]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '12'))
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
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result.value
}

// ---------------- 打补丁 ----------------
// 关键：必须幂等（重复注入不叠加），并且对 dispose 精确配对。
const PATCH = `(() => {
  if (window.__leakProbe) return 'already'
  const C = { ro: 0, io: 0, mo: 0, listen: {}, timer: 0, raf: 0, img: 0, canvas: 0, worker: 0, ws: 0 }
  const live = { ro: new Set(), io: new Set(), mo: new Set() }
  window.__leakProbe = { C, live, snapshot: () => ({
    counters: JSON.parse(JSON.stringify(C)),
    liveRO: live.ro.size,
    liveIO: live.io.size,
    liveMO: live.mo.size,
    detach: document.querySelectorAll('[data-message-content]').length
  }) }

  for (const [key, Kind] of [['ro','ResizeObserver'],['io','IntersectionObserver'],['mo','MutationObserver']]) {
    const Orig = window[Kind]
    if (!Orig) continue
    const Patched = function (cb) {
      const inst = new Orig(cb)
      C[key] += 1
      live[key].add(inst)
      const od = inst.disconnect
      inst.disconnect = function () { live[key].delete(inst); return od.apply(this, arguments) }
      const ou = inst.unobserve
      if (ou) inst.unobserve = function (t) { try { return ou.apply(this, arguments) } finally { if (!inst.__n) {} } }
      return inst
    }
    Patched.prototype = Orig.prototype
    window[Kind] = Patched
  }

  // 事件监听：按「目标类型:事件名」计数净增
  const oAdd = EventTarget.prototype.addEventListener
  const oRem = EventTarget.prototype.removeEventListener
  const reg = new WeakMap()
  const tag = (t) => {
    if (t === window) return 'window'
    if (t === document) return 'document'
    if (t && t.nodeType === 1) return 'el:' + (t.tagName || '?')
    return 'other'
  }
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (fn) {
      const k = tag(this) + ':' + type
      C.listen[k] = (C.listen[k] || 0) + 1
      let set = reg.get(this)
      if (!set) { set = new Set(); reg.set(this, set) }
      set.add(k + '|' + (fn.__lid || (fn.__lid = Math.random().toString(36).slice(2))))
    }
    return oAdd.apply(this, arguments)
  }
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    if (fn) {
      const k = tag(this) + ':' + type
      C.listen[k] = (C.listen[k] || 0) - 1
    }
    return oRem.apply(this, arguments)
  }

  const oST = window.setTimeout, oCT = window.clearTimeout
  const oSI = window.setInterval, oCI = window.clearInterval
  window.setTimeout = function () { C.timer += 1; return oST.apply(window, arguments) }
  window.setInterval = function () { C.timer += 1; return oSI.apply(window, arguments) }
  window.clearTimeout = function (id) { if (id) C.timer -= 1; return oCT.apply(window, arguments) }
  window.clearInterval = function (id) { if (id) C.timer -= 1; return oCI.apply(window, arguments) }

  const oRAF = window.requestAnimationFrame
  if (oRAF) window.requestAnimationFrame = function () { C.raf += 1; return oRAF.apply(window, arguments) }

  const oImg = window.Image
  if (oImg) {
    window.Image = new Proxy(oImg, {
      construct(T, args) { C.img += 1; return new T(...args) }
    })
  }

  const oWS = window.WebSocket
  if (oWS) {
    window.WebSocket = new Proxy(oWS, {
      construct(T, args) { C.ws += 1; return new T(...args) }
    })
  }

  const oWorker = window.Worker
  if (oWorker) {
    window.Worker = new Proxy(oWorker, {
      construct(T, args) { C.worker += 1; return new T(...args) }
    })
  }

  return 'patched'
})()`

console.log('补丁：' + await evalJs(PATCH))

const N = await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`)
if (N < 2) { console.error('侧栏会话不足 2 个'); process.exit(3) }
console.log(`侧栏 ${N} 个会话，${cycles} 圈切换\n`)

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  return 1
})()`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1200))

const snap = async () => JSON.parse(await evalJs('JSON.stringify(window.__leakProbe.snapshot())'))
const first = await snap()
const priv0 = sampleTree(0).rows.find((x) => x.role === 'renderer')?.privMB ?? 0
console.log(`起点 Private ${priv0.toFixed(1)} MB\n`)

let cur = 1 % N
for (let c = 1; c <= cycles; c++) {
  await clickI(cur); cur = (cur + 1) % N
  await new Promise((r) => setTimeout(r, wait))
  await clickI(cur); cur = (cur + 1) % N
  await new Promise((r) => setTimeout(r, wait))
}

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1500))
const last = await snap()
const priv1 = sampleTree(0).rows.find((x) => x.role === 'renderer')?.privMB ?? 0

const deltaPriv = priv1 - priv0
console.log(`终点 Private ${priv1.toFixed(1)} MB  ⇒ 总增 ${deltaPriv.toFixed(1)} MB（${(deltaPriv / (cycles * 2)).toFixed(2)} MB/次点击）\n`)

console.log('=== 观察者净值 ===')
const rows = [
  ['ResizeObserver 建/销', last.counters.ro - first.counters.ro, last.liveRO - first.liveRO],
  ['IntersectionObserver 建/销', last.counters.io - first.counters.io, last.liveIO - first.liveIO],
  ['MutationObserver 建/销', last.counters.mo - first.counters.mo, last.liveMO - first.liveMO]
]
for (const [name, created, alive] of rows) {
  const flag = alive > 0 ? '  ⚠️ 存活增长' : ''
  console.log(`  ${pad(name, 30)} 新建 +${created}   存活变化 ${alive >= 0 ? '+' : ''}${alive}${flag}`)
}

console.log('\n=== 定时器 / RAF / Image / Worker / WS ===')
for (const k of ['timer', 'raf', 'img', 'worker', 'ws']) {
  const d = last.counters[k] - first.counters[k]
  console.log(`  ${pad(k, 10)} +${d}`)
}

console.log('\n=== 事件监听净增（只列非零，按量排序）===')
const keys = new Set([...Object.keys(first.counters.listen), ...Object.keys(last.counters.listen)])
const diffs = []
for (const k of keys) {
  const d = (last.counters.listen[k] || 0) - (first.counters.listen[k] || 0)
  if (d !== 0) diffs.push([k, d])
}
diffs.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
if (!diffs.length) console.log('  （全部为零 —— 监听器无净增）')
for (const [k, d] of diffs.slice(0, 25)) {
  console.log(`  ${pad(k, 42)} ${d > 0 ? '+' : ''}${d}${d > 0 ? '  ⚠️' : ''}`)
}

ws.close()
