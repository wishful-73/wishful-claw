// 归因实验：把「切会话」拆成不同动作，看哪个动作单独就能把 Private 拉起来。
//
// 背景：stress-longrun 已证明 renderer Private 每圈稳定涨 4.87MB，GC 后不回落，
// 而 JS 堆和 DOM 节点数纹丝不动 => 是原生内存（native）泄漏，不是 JS 泄漏。
//
// 三组实验，每组只做一种动作：
//   A. 只在侧栏点会话（触发 React 重渲染 + 可能的 IPC 拉消息）
//   B. 只做 IPC（直接调 window.electron.ipcRenderer，不碰 DOM）
//   C. 只做 WebSocket（纯渲染层，完全不过 IPC）
//
// 判据：哪一组 Private 有斜率，问题就在那条链上；都没有 => 是别的东西（比如
// ResizeObserver / 图片解码 / 字体）。
//
// 用法: node isolate-leak.mjs [--port 9334] [--mode switch|ipc|ws|idle] [--rounds 14]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'switch')
const rounds = Number(argOf('--rounds', '14'))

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
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result.value
}

// 每轮的动作定义。每轮都做同样多次，保证可比。
const ACTIONS = {
  // A. 点会话（真实用户操作路径）
  switch: `(async () => {
    const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
    const i = (window.__iso_i = ((window.__iso_i ?? 0) + 1) % items.length)
    items[i].click()
    return 'clicked ' + i
  })()`,
  // B. 只走 IPC：从 Vite 的模块图里拿 ipcClient，读会话列表，不碰 DOM。
  //    不能裸调 ipcRenderer.invoke('db/sessions-list') —— 这条通道在
  //    MESSAGEPACK_INVOKE_CHANNELS 里，必须经 ipcClient 走 MessagePack 封装，
  //    裸 invoke 参数类型不对会直接抛 Uncaught (in promise)。
  ipc: `(async () => {
    const url = '/src/lib/ipc/ipc-client.ts'
    const mod = await import(/* @vite-ignore */ url)
    const r = await mod.ipcClient.invoke('db/sessions-list', {})
    return 'ipc ok: ' + (Array.isArray(r) ? r.length : typeof r)
  })()`,
  // C. 纯渲染层，完全不经过 IPC
  ws: `(async () => {
    const el = document.createElement('div')
    el.textContent = 'x'.repeat(200)
    document.body.appendChild(el)
    el.remove()
    return 'ws ok'
  })()`,
  // D. 什么都不做（对照，看时间本身会不会涨）
  idle: `(async () => 'idle')()`
}

const SAMPLE = `JSON.stringify({
  heap: Math.round(performance.memory.usedJSHeapSize / 1048576),
  nodes: document.getElementsByTagName('*').length
})`

console.log(`模式 ${mode}，${rounds} 轮。每轮 GC 后记 Private。\n`)
const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
console.log(pad('轮', 4) + padL('heap', 7) + padL('nodes', 8) + padL('rendererPriv', 14) + padL('delta', 8))
console.log('-'.repeat(42))

const series = []
for (let i = 0; i <= rounds; i++) {
  if (i > 0) {
    try {
      await evalJs(ACTIONS[mode])
    } catch (e) {
      console.log('动作失败：' + e.message.slice(0, 80))
      break
    }
    await new Promise((r) => setTimeout(r, 800))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 1000))
  const m = JSON.parse(await evalJs(SAMPLE))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const priv = r ? r.privMB : 0
  const delta = series.length ? priv - series[series.length - 1].priv : 0
  series.push({ i, heap: m.heap, nodes: m.nodes, priv })
  console.log(pad(i, 4) + padL(m.heap, 7) + padL(m.nodes, 8) + padL(priv, 14) + padL(delta.toFixed(1), 8))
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
console.log(`\n后半段私有内存斜率 ${s.toFixed(2)} MB/轮  ⇒ ${Math.abs(s) < 1.5 ? '✅ 这条路径不涨' : '⚠️ 这条路径在涨'}`)
ws.close()
