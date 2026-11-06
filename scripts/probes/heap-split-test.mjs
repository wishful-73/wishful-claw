/*
 * 关键判别实验：JS 堆 vs backingStorage（ArrayBuffer 外部内存）vs 进程 RSS。
 *
 * 背景：T-089 的点击切换会话表现为「原生内存线性增长、GC 不回收」，
 * 但 usedJSHeapSize 几乎不动。可能有两种完全不同的解释：
 *   A. Uint8Array / ArrayBuffer 被某处留住 —— backingStorageSize 会跟着涨，
 *      因为 V8 的 ArrayBuffer 后备存储在 JS 堆之外（external）。
 *   B. WebView2 内部缓存（图像解码、style/layout、合成）—— 两者都不涨。
 *
 * Runtime.getHeapUsage 同时给 usedSize / totalSize / embedderHeapUsedSize /
 * backingStorageSize，一次就能把 A 和 B 分开。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const ROUNDS = Number(process.argv[2] ?? 20)
const SAMPLE_GAP = Number(process.argv[3] ?? 700)
const RENDERER_PID = process.argv[4]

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

const MB = (n) => Math.round((n / 1048576) * 10) / 10

async function sample() {
  const r = await send('Runtime.getHeapUsage')
  const u = r.result ?? {}
  return {
    used: MB(u.usedSize ?? 0),
    total: MB(u.totalSize ?? 0),
    embedder: MB(u.embedderHeapUsedSize ?? 0),
    backing: MB(u.backingStorageSize ?? 0)
  }
}

const clickNext = async () => {
  const r = await send('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `(() => {
      // 会话项是 <aside> 里的 <button>，高度 28px、有文字；
      // 顶部功能区按钮 31~32px，「设置」24px，分组折叠箭头 20px。
      const items = [...document.querySelectorAll('aside button')]
        .filter(el => {
          const h = el.getBoundingClientRect().height
          return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
        })
      if (!items.length) return '可点击会话项：0'
      const idx = Number(window.__probeIdx ?? 0) % items.length
      window.__probeIdx = idx + 1
      items[idx].click()
      return 'k' + idx + '/' + items.length
    })()`
  })
  return r.result?.result?.value
}

const rss = async () => {
  if (!RENDERER_PID) return null
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `(Get-Process -Id ${RENDERER_PID}).WorkingSet64`],
    { encoding: 'utf8' }
  )
  return MB(Number(out.trim()))
}

const fmt = (s) => `used=${s.used} total=${s.total} embedder=${s.embedder} backing=${s.backing}`

console.log('renderer PID:', RENDERER_PID ?? '(未提供)')
const rss0 = await rss()
console.log(`RSS 基线: ${rss0} MB`)
const base = await sample()
console.log(`堆基线: ${fmt(base)}`)
console.log('')
console.log('轮次  进度        used   backing  embedder   RSS')

for (let i = 1; i <= ROUNDS; i += 1) {
  const tag = await clickNext()
  await new Promise((r) => setTimeout(r, SAMPLE_GAP))
  const s = await sample()
  const r = await rss()
  console.log(
    [
      String(i).padStart(3),
      String(tag).padEnd(9),
      String(s.used).padStart(6),
      String(s.backing).padStart(8),
      String(s.embedder).padStart(9),
      r === null ? '' : String(r).padStart(6)
    ].join(' ')
  )
}

const end = await sample()
console.log('')
console.log(`堆增量: used ${(end.used - base.used).toFixed(1)}  backing ${(end.backing - base.backing).toFixed(1)}  embedder ${(end.embedder - base.embedder).toFixed(1)} MB`)
const rssEnd = await rss()
if (rssEnd !== null) console.log(`RSS 增量: ${(rssEnd - rss0).toFixed(1)} MB`)
ws.close()
