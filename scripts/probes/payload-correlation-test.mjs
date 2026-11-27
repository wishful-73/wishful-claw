/*
 * 载荷相关性：泄漏斜率是否随「会话数据量」缩放。
 *
 * 已排除（干净实例 14452，每轮 GC / 每次 purge）：
 *   纯 IPC db/messages-list     0.110 MB/次
 *   纯点击同会话               -0.005 MB/次
 *   换内容切换                  1.35~1.71 MB/次
 *   CSS 特效全关                斜率不变
 *   消息区 display:none         斜率只降 18%
 *   节点 3130 与 1094 的会话     斜率相同
 *
 * 但注意「节点数相同、斜率相同」这一条容易被过度解读：节点数少不代表数据量小。
 * worker 日志实测有一次 db/messages-list 返回 **53,991,193 字节（53.99 MB）**，
 * requestBytes 只有 71。也就是说单次切换搬的是几十 MB 的数据。
 *
 * 所以真正要问的是：斜率 ∝ 载荷吗？
 *   A 对：两个「重」会话互切
 *   B 对：两个「轻」会话互切
 * 同时用同一个 db/messages-list 把每个会话的字节数量出来做标定。
 *
 * 注意：测量载荷本身也会分配内存，所以标定放在独立阶段，之后 purge 再进斜率测试。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const SWITCHES = Number(process.argv[3] ?? 12)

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
const mem = () => {
  const [wsMb, priv] = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID};"$([math]::Round($p.WorkingSet64/1MB,1)) $([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
    { encoding: 'utf8' }
  )
    .trim()
    .split(/\s+/)
    .map(Number)
  return { ws: wsMb, priv }
}

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails)
    return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text).slice(0, 200)
  return r.result?.result?.value
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 800))
}

// ── 阶段 1：拿到会话 id + 每条的载荷字节数 ──
const sessions = await evaluate(`(async () => {
  const r = await window.api.workerRequest('db/sessions-list', {})
  const arr = Array.isArray(r) ? r : (r && (r.sessions || r.items)) || []
  return arr.slice(0, 10).map(s => ({ id: s.id, title: (s.title || '').slice(0, 20) }))
})()`)

if (typeof sessions === 'string' || !Array.isArray(sessions)) {
  console.log('拿不到会话列表:', sessions)
  ws.close()
  process.exit(1)
}
console.log(`会话 ${sessions.length} 个`)
console.log('')

// 用 db/messages-list 的量级标定（只测字节量，不渲染）
for (const s of sessions) {
  const bytes = await evaluate(`(async () => {
    const r = await window.api.workerRequest('db/messages-list', { sessionId: ${JSON.stringify(s.id)} })
    const arr = Array.isArray(r) ? r : []
    let total = 0
    for (const row of arr) {
      for (const v of Object.values(row)) {
        if (typeof v === 'string') total += v.length
        else if (v && typeof v === 'object') total += JSON.stringify(v).length
      }
    }
    return { rows: arr.length, chars: total }
  })()`)
  if (bytes && typeof bytes === 'object') {
    s.rows = bytes.rows
    s.mb = Math.round((bytes.chars / 1048576) * 10) / 10
    console.log(`  ${String(s.mb).padStart(6)} MB  ${String(s.rows).padStart(4)} 行  ${s.title}`)
  }
}
console.log('')

// 按体积排序，取最重两个 / 最轻两个（要有消息）
const withData = sessions.filter((s) => (s.mb ?? 0) > 0).sort((a, b) => b.mb - a.mb)
if (withData.length < 2) {
  console.log('可用会话太少')
  ws.close()
  process.exit(1)
}

const heavy = [withData[0], withData[1] ?? withData[0]]
const light = [withData[withData.length - 1], withData[withData.length - 2] ?? withData[withData.length - 1]]

// 用标题定位侧栏里的按钮下标
const clickByTitle = async (title) => {
  const r = await evaluate(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(title)}))
    if (idx < 0) return 'miss'
    items[idx].click()
    return idx
  })()`)
  return r
}

await gc()

async function slope(label, a, b) {
  if (a.id === b.id) {
    console.log(`${label}: 两个会话相同，跳过`)
    return null
  }
  // 先落到 a，稳定
  await clickByTitle(a.title)
  await new Promise((r) => setTimeout(r, 1200))
  await gc()
  const before = mem()
  for (let n = 0; n < SWITCHES; n += 1) {
    await clickByTitle(n % 2 === 0 ? b.title : a.title)
    await new Promise((r) => setTimeout(r, 850))
    await gc()
  }
  const after = mem()
  const per = (after.priv - before.priv) / SWITCHES
  console.log(
    `${label.padEnd(30)} 载荷均值 ${((a.mb + b.mb) / 2).toFixed(1)} MB  ` +
      `Private ${(after.priv - before.priv).toFixed(1)} MB / ${SWITCHES} 次 = ${per.toFixed(3)} MB/次`
  )
  return { per, mb: (a.mb + b.mb) / 2 }
}

console.log(`重会话对: ${heavy[0].title} (${heavy[0].mb} MB) ⇄ ${heavy[1].title} (${heavy[1].mb} MB)`)
console.log(`轻会话对: ${light[0].title} (${light[0].mb} MB) ⇄ ${light[1].title} (${light[1].mb} MB)`)
console.log('')

const h = await slope('A 重会话互切', heavy[0], heavy[1])
const l = await slope('B 轻会话互切', light[0], light[1])

console.log('')
console.log('=== 判决 ===')
if (h && l) {
  console.log(`重 ${h.per.toFixed(3)} MB/次（载荷 ${h.mb} MB）`)
  console.log(`轻 ${l.per.toFixed(3)} MB/次（载荷 ${l.mb} MB）`)
  console.log('')
  if (l.per > 0.4 && Math.abs(h.per - l.per) < 0.4) {
    console.log('→ 斜率与载荷无关。每次切换是**固定成本**，不是数据搬运。')
  } else if (h.per > l.per * 1.8) {
    console.log('→ 斜率 ∝ 载荷。泄漏跟着数据量走，往消息对象/序列化/字符串查。')
  } else if (l.per <= 0.4) {
    console.log('→ 轻会话不漏、重会话才漏：存在体积阈值，同样指向数据量。')
  }
}
ws.close()
