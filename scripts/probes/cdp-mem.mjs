// 内存实测：强制 GC 前后对比。
//
// 判据（老郑定过的铁律）：**GC 后回得去就不是泄漏**。
// RSS 虚高会被误判，必须和 usedJSHeapSize 一起看。
//
// 用法: node cdp-mem.mjs --port 9334 [--rounds 3]
//
// 做三件事：
//   1. 采样 used/total heap + DOM 节点数
//   2. HeapProfiler.collectGarbage 强制回收
//   3. 再采一次，比较差值
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = Number(argOf('--port', '9334'))
const rounds = Number(argOf('--rounds', '3'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`CDP :${port} 上没有 page 目标`)
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
})

let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})

function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 30000)
  })
}

const SAMPLE = `JSON.stringify({
  used: Math.round(performance.memory.usedJSHeapSize / 1048576),
  total: Math.round(performance.memory.totalJSHeapSize / 1048576),
  limit: Math.round(performance.memory.jsHeapSizeLimit / 1048576),
  nodes: document.getElementsByTagName('*').length,
  scrollTop: (() => {
    const el = [...document.querySelectorAll('div')].find(
      (d) => /^(auto|scroll)$/.test(getComputedStyle(d).overflowY) && d.scrollHeight > d.clientHeight + 8
    );
    return el ? Math.round(el.scrollTop) : null;
  })(),
  viewport: innerWidth + 'x' + innerHeight
})`

async function sample() {
  const r = await send('Runtime.evaluate', { expression: SAMPLE, returnByValue: true })
  return JSON.parse(r.result.value)
}

const rows = []
for (let i = 0; i < rounds; i++) {
  const before = await sample()
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 800))
  const after = await sample()
  rows.push({ round: i + 1, before, after, reclaimed: before.used - after.used })
}

console.log(JSON.stringify({ url: page.url, title: page.title, rounds: rows }, null, 2))
ws.close()
