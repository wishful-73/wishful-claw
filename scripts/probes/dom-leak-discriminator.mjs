/*
 * 判别 A：DOM 侧是否泄漏。
 *
 * 上一轮结论：切 12 次 RSS +137.8 MB，4 次强制 GC 后 RSS 只涨不降。
 * 那就不是「惰性 GC」，是原生内存真被保住。
 *
 * 现在要分清两种完全不同的成因：
 *   A1  DOM 节点 / 事件监听器脱离文档后仍被引用 → nodes、listeners 逐轮上涨
 *   A2  绘制侧缓存（Skia picture、字体、合成层）→ nodes、listeners 持平但 RSS 涨
 *
 * 每轮同时读 counters + RSS，斜率一比就出来。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const ROUNDS = Number(process.argv[2] ?? 12)
const RENDERER_PID = process.argv[3]

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))

const { execFileSync } = await import('node:child_process')
const rss = () =>
  RENDERER_PID
    ? Math.round(
        (Number(
          execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${RENDERER_PID}).WorkingSet64`], {
            encoding: 'utf8'
          }).trim()
        ) /
          1048576) *
          10
      ) / 10
    : null

const counters = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 600))
  const c = await send('Memory.getDOMCounters')
  return { nodes: c.result.nodes, listeners: c.result.jsEventListeners, docs: c.result.documents }
}

const clickNext = async () => {
  const r = await send('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `(() => {
      const items = [...document.querySelectorAll('aside button')].filter(el => {
        const h = el.getBoundingClientRect().height
        return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
      })
      if (!items.length) return 'none'
      const idx = Number(window.__probeIdx ?? 0) % items.length
      window.__probeIdx = idx + 1
      items[idx].click()
      return 'k' + idx
    })()`
  })
  return r.result?.result?.value
}

const base = await counters()
const rss0 = rss()
console.log(`renderer ${RENDERER_PID} 基线: nodes=${base.nodes} listeners=${base.listeners} docs=${base.docs} RSS=${rss0} MB`)
console.log('')
console.log('轮次 目标  nodes  listeners  docs   RSS')
let prev = base
const rows = []
for (let i = 1; i <= ROUNDS; i += 1) {
  const tag = await clickNext()
  await new Promise((r) => setTimeout(r, 900))
  const c = await counters()
  const m = rss()
  rows.push({ nodes: c.nodes, listeners: c.listeners, rss: m })
  console.log(
    [
      String(i).padStart(3),
      String(tag).padEnd(4),
      String(c.nodes).padStart(6),
      String(c.listeners).padStart(10),
      String(c.docs).padStart(5),
      m === null ? '' : String(m).padStart(6)
    ].join(' ')
  )
  prev = c
}

const last = rows[rows.length - 1]
console.log('')
console.log(`净变化: nodes ${last.nodes - base.nodes}  listeners ${last.listeners - base.listeners}  RSS ${(last.rss - rss0).toFixed(1)} MB`)
ws.close()
