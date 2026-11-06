// 一次性诊断：通过 CDP 读 renderer 的 JS 堆，并在强制 GC 前后对比。
// 用法：node scripts/probes/cdp-heap.mjs <port>
// 需要壳以 --remote-debugging-port=<port> 启动。验完即弃。

const port = process.argv[2] ?? '9222'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchJson(url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url)
      if (res.ok) return await res.json()
    } catch {
      /* 端口还没起来 */
    }
    await sleep(500)
  }
  throw new Error(`取不到 ${url}`)
}

const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`)
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page target：', JSON.stringify(targets, null, 2))
  process.exit(1)
}
console.log('target:', page.url)

const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()

function send(method, params = {}) {
  const msgId = ++id
  ws.send(JSON.stringify({ id: msgId, method, params }))
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject })
    setTimeout(() => {
      if (pending.has(msgId)) {
        pending.delete(msgId)
        reject(new Error(`${method} 超时`))
      }
    }, 20000)
  })
}

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
})

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
  return r.result?.value
}

const heapExpr = `JSON.stringify({
  used:  performance.memory.usedJSHeapSize,
  total: performance.memory.totalJSHeapSize,
  limit: performance.memory.jsHeapSizeLimit,
  dom:   document.getElementsByTagName('*').length,
  nodes: performance.memory.usedJSHeapSize
})`

const readHeap = async () => JSON.parse(await evalJs(heapExpr))

const before = await readHeap()
console.log('\n=== GC 前 ===')
console.log(`usedJSHeap  ${(before.used / 1048576).toFixed(1)} MB`)
console.log(`totalJSHeap ${(before.total / 1048576).toFixed(1)} MB`)
console.log(`heapLimit   ${(before.limit / 1048576).toFixed(1)} MB`)
console.log(`DOM 节点    ${before.dom}`)

await send('HeapProfiler.enable')
await send('HeapProfiler.collectGarbage')
await sleep(1500)

const after = await readHeap()
console.log('\n=== 强制 GC 后 ===')
console.log(`usedJSHeap  ${(after.used / 1048576).toFixed(1)} MB`)
console.log(`totalJSHeap ${(after.total / 1048576).toFixed(1)} MB`)
console.log(`DOM 节点    ${after.dom}`)

const drop = (before.used - after.used) / 1048576
console.log(`\nJS 堆回落 ${drop.toFixed(1)} MB`)

// 走 CDP 拿一次真实堆统计（按类型分组，看谁占大头）
const stats = await send('Runtime.getHeapUsage').catch(() => null)
if (stats) {
  console.log(`\nCDP getHeapUsage: used ${(stats.usedSize / 1048576).toFixed(1)} MB / total ${(stats.totalSize / 1048576).toFixed(1)} MB`)
}

ws.close()
