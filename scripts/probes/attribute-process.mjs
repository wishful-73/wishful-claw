// T-089 全员归因：此前所有脚本只读 role==='renderer' 的 Private。
// 如果真正膨胀的是 gpu / webview2-host / shell / worker，那前面「renderer 泄漏」的前提就是错的。
//
// 本轮：切会话 20 次，逐进程记录 Private 首末值，按增量排序，同时打印进程角色与 pid。
//
// 已排除（别重复）：
//   - V8 堆恒定 79~83MB；DOM 建删不漏；IPC 小/大载荷不漏；RO 存活 +1；监听器净减
//   - backdrop-filter 只占两成；nodisplay 仍漏 0.99MB/次（渲染层只占约 20%）
//   - 未平台化：36 次线性 +43.6MB
//
// 用法: node attribute-process.mjs [--port 9334] [--clicks 20] [--wait 1200]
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

const N = await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`)
if (N < 2) { console.error('侧栏会话不足 2 个'); process.exit(3) }
console.log(`侧栏 ${N} 个会话，${clicks} 次点击\n`)

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  return 1
})()`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

// 三轮采样取中位数，压掉采样噪声
function medians(times = 3) {
  const acc = new Map()
  for (let t = 0; t < times; t++) {
    const tree = sampleTree(0)
    for (const r of tree.rows) {
      const cur = acc.get(r.pid) ?? { role: r.role, ws: [], priv: [] }
      cur.ws.push(r.wsMB); cur.priv.push(r.privMB)
      acc.set(r.pid, cur)
    }
  }
  const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]
  const out = new Map()
  for (const [pid, v] of acc) out.set(pid, { role: v.role, ws: med(v.ws), priv: med(v.priv) })
  return out
}

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1500))
const before = medians()
const sumBefore = [...before.values()].reduce((a, v) => a + v.priv, 0)
console.log(`起点：${before.size} 个进程，Private 合计 ${sumBefore.toFixed(1)} MB\n`)

let cur = 1 % N
for (let k = 1; k <= clicks; k++) {
  await clickI(cur); cur = (cur + 1) % N
  await new Promise((r) => setTimeout(r, wait))
}
await new Promise((r) => setTimeout(r, 2000))
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 2000))
const after = medians()
const sumAfter = [...after.values()].reduce((a, v) => a + v.priv, 0)

console.log(`终点：${after.size} 个进程，Private 合计 ${sumAfter.toFixed(1)} MB`)
console.log(`总增 ${(sumAfter - sumBefore).toFixed(1)} MB / ${clicks} 次 = ${((sumAfter - sumBefore) / clicks).toFixed(2)} MB/次\n`)

console.log(pad('角色', 26) + padL('pid', 8) + padL('起', 9) + padL('末', 9) + padL('Δ', 9) + padL('Δ/次', 9))
console.log('-'.repeat(70))

const rows = []
for (const [pid, v] of after) {
  const b = before.get(pid)
  if (!b) { rows.push({ role: v.role, pid, b: NaN, a: v.priv, d: NaN }); continue }
  rows.push({ role: v.role, pid, b: b.priv, a: v.priv, d: v.priv - b.priv })
}
rows.sort((x, y) => (y.d || 0) - (x.d || 0))
for (const r of rows) {
  const dPer = Number.isFinite(r.d) ? (r.d / clicks).toFixed(2) : '新增'
  const mark = Number.isFinite(r.d) && r.d > clicks * 0.2 ? ' ⚠️' : ''
  console.log(
    pad(r.role, 26) + padL(r.pid, 8) +
    padL(Number.isFinite(r.b) ? r.b.toFixed(1) : '-', 9) +
    padL(r.a.toFixed(1), 9) +
    padL(Number.isFinite(r.d) ? r.d.toFixed(1) : '-', 9) +
    padL(dPer, 9) + mark
  )
}

// 消失/新增的进程
const gone = [...before.keys()].filter((p) => !after.has(p))
if (gone.length) console.log('\n已退出进程：' + gone.join(', '))

ws.close()
