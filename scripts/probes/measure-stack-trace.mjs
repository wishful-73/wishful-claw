/*
 * 抓 performance.measure 的调用栈：谁在每轮切换造 1000+ 条 measure？
 *
 * 已知：
 *   - performance.getEntriesByType('measure').length 可达 50 万条，永不清理
 *   - clearMeasures() 一次性释放 418 MB Private（783.5 → 365.4）
 *   - measure 名字是 React 组件名（PopperProvider / HoverCard / Primitive.div）
 *     + "Mount"/"Update"/"Cascading Update" —— 典型 React DevTools Profiler 轨道命名
 *   - 但 __REACT_DEVTOOLS_GLOBAL_HOOK__.renderers.size === 0
 *
 * 做法：包装 performance.measure，只对前 K 次调用记录 Error().stack，
 * 之后直接转发（避免自身变成开销）。按栈首行聚合，看调用方模块。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const pid = process.argv[2]
const K = Number(process.argv[3] ?? 120)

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
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 400)
  return r.result?.result?.value
}

// 装钩子：记录栈
const install = await ev(`(() => {
  if (window.__measureSpy) { window.__measureSpy.calls.length = 0; window.__measureSpy.on = true; return 'reused' }
  const spy = { on: true, calls: [], limit: ${K} }
  window.__measureSpy = spy
  const orig = Performance.prototype.measure
  Performance.prototype.measure = function (...a) {
    if (spy.on && spy.calls.length < spy.limit) {
      const st = (new Error('spy')).stack || ''
      const lines = st.split('\\n').slice(2, 9)
      let name = ''
      try {
        name = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].name) || ''
      } catch (_) { name = '<obj>' }
      spy.calls.push({ name, lines })
    }
    return orig.apply(this, a)
  }
  return 'installed'
})()`)
console.log('钩子:', install)

const TITLES = await ev(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)
const clickTitle = (t) =>
  ev(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click(); return 'ok'
  })()`)

if (!Array.isArray(TITLES) || TITLES.length < 2) {
  console.log('会话不足:', TITLES)
  ws.close()
  process.exit(1)
}

console.log(`清空后互切一次会话，抓前 ${K} 次 measure 的栈`)
await ev(`performance.clearMeasures()`)
await clickTitle(TITLES[1])
await new Promise((r) => setTimeout(r, 1600))

const calls = await ev(`(() => {
  window.__measureSpy.on = false
  return JSON.stringify(window.__measureSpy.calls)
})()`)
let parsed = []
try {
  parsed = JSON.parse(calls)
} catch (e) {
  console.log('解析失败:', String(calls).slice(0, 300))
}
console.log(`抓到 ${parsed.length} 次`)

// 按「栈里第一个非 spy 帧」聚合
const frames = new Map()
for (const c of parsed) {
  const key = (c.lines || [])
    .map((l) => l.trim())
    .filter((l) => l && !l.includes('spy') && !l.startsWith('at Performance.measure'))
    .slice(0, 2)
    .join(' | ')
  const cur = frames.get(key) ?? { n: 0, sampleNames: [] }
  cur.n += 1
  if (cur.sampleNames.length < 3) cur.sampleNames.push(c.name.replace(/\u200b/g, '<ZWSP>'))
  frames.set(key, cur)
}
const sorted = [...frames.entries()].sort((a, b) => b[1].n - a[1].n)
console.log('')
console.log('=== 调用方聚合 ===')
for (const [k, v] of sorted.slice(0, 8)) {
  console.log(`${String(v.n).padStart(4)} 次  ${k.slice(0, 200)}`)
  console.log(`       名字样本: ${v.sampleNames.join(' / ')}`)
}

console.log('')
console.log('=== 一条完整原始栈 ===')
const first = parsed[0]
if (first) console.log(first.name.replace(/\u200b/g, '<ZWSP>') + '\n' + first.lines.join('\n'))
ws.close()
