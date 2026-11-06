// 压测：反复切换会话，观察 renderer 的 JS 堆 / DOM 节点 / WebView2 工作集是否上涨。
//
// 判据（铁律）：GC 后回得去就不是泄漏。RSS 必须和 usedJSHeapSize 一起看。
//
// 用法: node stress-switch-session.mjs [--port 9334] [--rounds 30] [--gap 900]
//   --rounds  切换轮数（每轮点一个会话）
//   --gap     每次点击后等待毫秒（让渲染与 IPC 落定）
//
// 输出：每轮一行，末尾给 GC 前后对比 + 进程树聚合。
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}

const port = Number(argOf('--port', '9334'))
const rounds = Number(argOf('--rounds', '30'))
const gap = Number(argOf('--gap', '900'))

// ---------- CDP ----------
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error('no page target')
  process.exit(2)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? 'eval error')
  return r.result.value
}

const SAMPLE = `JSON.stringify({
  used: Math.round(performance.memory.usedJSHeapSize / 1048576),
  total: Math.round(performance.memory.totalJSHeapSize / 1048576),
  nodes: document.getElementsByTagName('*').length,
  msgNodes: document.querySelectorAll('[data-message-content] *').length,
  sessions: document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length
})`

const sample = async () => JSON.parse(await evalJs(SAMPLE))

// ---------- 进程树 ----------
function treeTotal() {
  try {
    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'proc-tree.ps1')],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    )
    const d = JSON.parse(raw)
    const renderer = (Array.isArray(d.rows) ? d.rows : [d.rows]).find((r) => r.role === 'renderer(主窗)' || r.role === 'renderer(其他窗)')
    return { totalMB: d.totalMB, rendererMB: renderer ? renderer.wsMB : null }
  } catch {
    return { totalMB: null, rendererMB: null }
  }
}

// ---------- 找会话项并发点击 ----------
const CLICK_SESSION = (idx) => `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (!items.length) return 'no-session-items'
  const el = items[${idx} % items.length]
  el.click()
  return el.textContent.trim().slice(0, 40)
})()`

const base = await sample()
const baseTree = treeTotal()
console.log(`基线: heap=${base.used}MB nodes=${base.nodes} msgNodes=${base.msgNodes} sessions=${base.sessions} | 进程树 ${baseTree.totalMB}MB renderer ${baseTree.rendererMB}MB\n`)
console.log('轮次'.padEnd(6) + 'heap'.padStart(7) + 'nodes'.padStart(8) + 'msgNodes'.padStart(10) + '  目标')

const rows = []
for (let i = 0; i < rounds; i++) {
  let label = ''
  try {
    label = await evalJs(CLICK_SESSION(i))
  } catch (e) {
    label = 'ERR ' + e.message.slice(0, 30)
  }
  await new Promise((r) => setTimeout(r, gap))
  const s = await sample()
  rows.push({ round: i + 1, ...s, label })
  if (i % 5 === 0 || i === rounds - 1) {
    console.log(String(i + 1).padEnd(6) + String(s.used).padStart(7) + String(s.nodes).padStart(8) + String(s.msgNodes).padStart(10) + '  ' + String(label).slice(0, 30))
  }
}

// ---------- GC 判决 ----------
await new Promise((r) => setTimeout(r, 1500))
const beforeGC = await sample()
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1500))
const afterGC = await sample()
const endTree = treeTotal()

console.log('\n=== GC 判决 ===')
console.log(`切换 ${rounds} 轮后：heap 峰值 ${Math.max(...rows.map((r) => r.used))}MB, 末值 ${beforeGC.used}MB`)
console.log(`GC 前 heap=${beforeGC.used}MB nodes=${beforeGC.nodes} msgNodes=${beforeGC.msgNodes}`)
console.log(`GC 后 heap=${afterGC.used}MB nodes=${afterGC.nodes} msgNodes=${afterGC.msgNodes}`)
console.log(`回收 ${beforeGC.used - afterGC.used}MB  ⇒ ${beforeGC.used - afterGC.used >= rounds * 0.5 ? '⚠️ 可疑：回收量随轮数增长' : '✅ 无累积（回收量不随轮数增长）'}`)
console.log(`\n进程树：基线 ${baseTree.totalMB}MB → 结束 ${endTree.totalMB}MB（Δ ${endTree.totalMB - baseTree.totalMB}MB）`)
console.log(`renderer WS：${baseTree.rendererMB}MB → ${endTree.rendererMB}MB（Δ ${endTree.rendererMB - baseTree.rendererMB}MB）`)

ws.close()
