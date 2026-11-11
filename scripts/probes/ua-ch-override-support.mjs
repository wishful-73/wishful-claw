/**
 * T-272 立项前的可行性实测：CDP 到底有没有「不发送 UA-CH」的开关？
 *
 * ## 背景
 *
 * 移动态（iPhone Safari）我们发了三个空值头：
 *
 * ```
 * sec-ch-ua: ""            sec-ch-ua-mobile: ?0            sec-ch-ua-platform: ""
 * ```
 *
 * 真 Safari 一个都不发。dev 端用 httpbin 在**服务端**确认过，不是页面内看错。
 * 空值 vs 不发语义完全不同：站点看到 `?0` 配 iPhone UA 就知道是仿真器。
 *
 * ## 本探针只回答一个问题
 *
 * 有没有**零代价**的关掉手段。候选按代价从低到高：
 *
 * 1. `Emulation.setClientHintsOverride`（若存在）—— 代价为零
 * 2. 清掉 `userAgentMetadata` 再 setUserAgentOverride —— 代价为零，但要验证 hints 是否回落
 * 3. `WebResourceRequested` 逐个请求删头 —— 确定有效，但每请求一次 COM 往返
 *
 * 第 3 条要改 Rust，不在本探针范围。这里只测前两条能否成立。
 *
 * ## 实测法
 *
 * 直接对 pane 的 CDP target 发命令（pane 在 9334 的 `/json/list` 里可见），
 * 再让页面 fetch 本地服务，服务端把三个头的**存在性 + 值**回给探针。
 *
 * 用法：node scripts/probes/ua-ch-override-support.mjs [--port 9334] [--title httpbin]
 *       退出码 0 = 存在零代价方案；3 = 只有高代价方案；2 = CDP 不通。
 */
import WebSocket from 'ws'
import { createServer } from 'node:http'

const argv = process.argv.slice(2)
const argOf = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const PORT = Number(argOf('port', '9334'))
const TITLE = argOf('title', 'httpbin')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 三个 UA-CH 头：存在性与值分开记，`undefined` ≠ 空串。 */
const CH_KEYS = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']

const server = createServer((req, res) => {
  if (req.url === '/echo') {
    const ch = {}
    for (const k of CH_KEYS) {
      ch[k] = Object.prototype.hasOwnProperty.call(req.headers, k)
        ? { present: true, value: String(req.headers[k]) }
        : { present: false }
    }
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    res.end(JSON.stringify({ ua: req.headers['user-agent'], ch }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><meta charset="utf-8"><title>uach-probe</title><body>ok</body>')
})
const port = await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)))
const BASE = `http://127.0.0.1:${port}`

async function targets() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`)
    return await r.json()
  } catch {
    return null
  }
}

function open(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    ws.on('open', () => resolve(ws))
    ws.on('error', reject)
  })
}

let msgId = 0
function send(ws, method, params = {}, timeoutMs = 8000) {
  const id = ++msgId
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg)
      resolve({ timeout: true, method })
    }, timeoutMs)
    const onMsg = (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMsg)
      resolve(msg)
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

/** 在当前页 fetch 一次，拿服务端看到的三个头。 */
async function sniff(ws) {
  const expr = `fetch(${JSON.stringify(BASE + '/echo')}, { cache: 'no-store' }).then(r => r.text()).catch(e => 'ERR:' + e.message)`
  const r = await send(ws, 'Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  const val = r.result?.result?.value
  if (typeof val !== 'string') return { error: r.timeout ? 'timeout' : JSON.stringify(r.result ?? r) }
  try {
    return JSON.parse(val)
  } catch {
    return { error: val.slice(0, 160) }
  }
}

const fmt = (snap) => {
  if (!snap || snap.error) return `取不到：${snap?.error ?? 'null'}`
  const parts = CH_KEYS.map((k) =>
    snap.ch[k].present ? `${k}=${JSON.stringify(snap.ch[k].value)}` : `${k}=没发`
  )
  return parts.join('  |  ')
}

// ---- 主流程 -----------------------------------------------------------------

const list = await targets()
if (!list) {
  console.log(`CDP ${PORT} 不通（dev 壳没开？）`)
  server.close()
  process.exit(2)
}

const page = list.find((t) => t.type === 'page' && (t.url.includes(TITLE) || t.title.includes(TITLE)))
if (!page) {
  console.log(`没找到标题/URL 含 "${TITLE}" 的 target。现有：`)
  for (const t of list) console.log(`  ${t.type.padEnd(8)} ${t.title} | ${t.url}`)
  server.close()
  process.exit(2)
}

console.log(`target: ${page.title} | ${page.url}`)
const ws = await open(page.webSocketDebuggerUrl)
await send(ws, 'Runtime.enable')

const baseline = await sniff(ws)
console.log('')
console.log('[基线]', fmt(baseline))

// 候选 1：Emulation.setClientHintsOverride（不存在的话 CDP 会回 error，不报异常）
const c1 = await send(ws, 'Emulation.setClientHintsOverride', {
  clientHints: [],
  origins: ['*']
})
const c1Exists = !c1.error && !c1.timeout
console.log('')
console.log('候选 1 Emulation.setClientHintsOverride 存在 :', c1Exists ? 'YES' : `NO（${c1.error?.message ?? 'timeout'}）`)
let afterC1 = null
if (c1Exists) {
  await sleep(400)
  afterC1 = await sniff(ws)
  console.log('        清空后 :', fmt(afterC1))
}

// 候选 2：setUserAgentOverride 只给 ua 字符串、不带 userAgentMetadata
const c2 = await send(ws, 'Emulation.setUserAgentOverride', { userAgent: '' })
console.log('')
console.log('候选 2 setUserAgentOverride(仅 ua 串) :', c2.error ? `NO（${c2.error.message}）` : 'YES')
await sleep(400)
const afterC2 = await sniff(ws)
console.log('        复位后 :', fmt(afterC2))

ws.close()
server.close()

// ---- 判据 -------------------------------------------------------------------

const chPresent = (s) =>
  !!s && !s.error && CH_KEYS.some((k) => s.ch[k].present)
const zeroCost = (s) => !!s && !s.error && !chPresent(s)

const pass1 = zeroCost(afterC1)
const pass2 = zeroCost(afterC2)

console.log('')
console.log('判据 候选 1 后三个头全消失 :', pass1 ? 'PASS' : 'FAIL')
console.log('判据 候选 2 后三个头全消失 :', pass2 ? 'PASS' : 'FAIL')

if (pass1 || pass2) {
  console.log('')
  console.log('结论：存在零代价方案，T-272 可以按这个改。')
  process.exit(0)
}
console.log('')
console.log('结论：CDP 层没有零代价方案。要真不发，只剩 WebResourceRequested 删头（每请求一次 COM 往返）。')
process.exit(3)
