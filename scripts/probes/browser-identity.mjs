/**
 * T-270 身份一致性探针（端到端）。
 *
 * `about:blank` 不是安全上下文 ⇒ `navigator.userAgentData` 压根不存在，
 * 拿它验 hints 必假阴性。所以起一个 127.0.0.1 的本地服务（localhost 属
 * 「potentially trustworthy origin」，算安全上下文），页面把**自己看到的**
 * UA / brands 和服务端**收到的** Sec-CH-UA 一起回给探针。
 *
 * 判据（A1 + A2 + BUG-A 同时看）：
 *   1. 页面 UA 与目标 UA 一致
 *   2. 服务端 Sec-CH-UA 里没有 `WebView2`
 *   3. 非 Chromium UA（iOS Safari）时，brands 不该出现 `Google Chrome`
 *   4. `edge` 预设时，UA 与 brands 必须**同为 Edge**（关模拟后不许变成 Chrome）
 *   5. 移动态（android/ios）**不许发空值 UA-CH 头**
 *
 * ## 第 5 条为什么单列（T-272）
 *
 * 原版只读 `headers['sec-ch-ua'] ?? null`，把「头没发」和「头发了但值为空串」
 * 读成同一个 `null` —— 判据 2「不含 WebView2」对空串恒真，于是 iOS 那条
 * 一直报 PASS。dev 端用 httpbin 看到的是**头存在、值为 `""`**，真 Safari
 * 一个都不发。空值比不发更假：站点一看就知道是仿真器在硬凑。
 *
 * 现在把 `sec-ch-ua` / `sec-ch-ua-mobile` / `sec-ch-ua-platform` 的
 * **存在性**和**值**分开记，`?0` 这种「有值但没意义」的也算发了。
 *
 * 用法：node scripts/probes/browser-identity.mjs [android|ios|edge]
 *       退出码 0 = 判据全过；1 = 有判据 FAIL；2 = CDP 不通。
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const CDP = resolve(HERE, 'cdp-eval.mjs')

const UAS = {
  android:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  ios:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  // 「关闭模拟」要恢复的桌面身份。宿主是 WebView2 ⇒ 原生 UA 带 `Edg/`，
  // hints 也必须是 Edge。UA 说 Chrome、brands 说 Edge 就是 BUG-A 那种缝合。
  edge:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0'
}

const KEY = ['ios', 'edge'].includes(process.argv[2]) ? process.argv[2] : 'android'
const TARGET_UA = UAS[KEY]

/** 服务端收到的请求头，由页面 fetch 回来 —— 这是唯一能看见 Sec-CH-UA 的角度。 */
let received = null

/**
 * 三个 UA-CH 头的**存在性 + 值**。
 *
 * 键为 `undefined` = 这个头根本没发（真 Safari 就是这个样子）；
 * 为空串 = 发了但值空 —— 两者语义完全不同，不能合并。
 */
function sniffChHeaders(headers) {
  const keys = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']
  const out = {}
  for (const k of keys) {
    const present = Object.prototype.hasOwnProperty.call(headers, k)
    out[k] = present ? { present: true, value: String(headers[k]) } : { present: false }
  }
  return out
}

const server = createServer((req, res) => {
  if (req.url === '/echo') {
    received = {
      ua: req.headers['user-agent'],
      chUa: req.headers['sec-ch-ua'] ?? null,
      ch: sniffChHeaders(req.headers)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(received))
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><meta charset="utf-8"><title>hints-probe</title><body>ok</body>')
})

const port = await new Promise((ok) => {
  server.listen(0, '127.0.0.1', () => ok(server.address().port))
})
const base = `http://127.0.0.1:${port}`

const script = `
(async () => {
  const el = document.createElement('wishful-webview')
  el.setAttribute('useragent', ${JSON.stringify(TARGET_UA)})
  el.style.cssText = 'position:fixed;left:0;top:0;width:420px;height:320px;'
  document.body.appendChild(el)
  el.setAttribute('src', ${JSON.stringify(base + '/')})
  await new Promise((r) => setTimeout(r, 3500))

  let pageUa = 'ERR', brands = 'ERR', server = 'ERR'
  try { pageUa = await el.executeJavaScript('navigator.userAgent') } catch (e) { pageUa = 'ERR:' + e.message }
  try { brands = await el.executeJavaScript('JSON.stringify(navigator.userAgentData ? navigator.userAgentData.brands : "NO-UADATA")') } catch (e) { brands = 'ERR:' + e.message }
  try { server = await el.executeJavaScript('fetch("/echo").then(r => r.text())') } catch (e) { server = 'ERR:' + e.message }

  el.remove()
  await new Promise((r) => setTimeout(r, 400))
  return JSON.stringify({ pageUa, brands, server })
})()
`

// 建窗 + 三段取值 + fetch 回环，15s 的默认超时不够（cdp-eval 默认值），显式放宽。
//
// 必须用**异步** spawn：`spawnSync` 会阻塞本进程的 event loop，上面那个
// HTTP 服务就再也不 accept 了 —— 被探的页面一直卡在加载中，取值全超时。
// 这个坑第一版就踩了，表现是「页面 UA: ERR 超时」而不是任何 UA 问题。
const child = spawn(process.execPath, [CDP, '--timeout', '45000', '--expr', script], {
  stdio: ['ignore', 'pipe', 'pipe']
})
let stdout = ''
child.stdout.on('data', (c) => (stdout += c))
const code = await new Promise((ok) => child.on('close', ok))
server.close()
if (code === 4) {
  console.log('CDP 超时（dev 壳没开或 9334 不通）')
  process.exit(2)
}

const raw = stdout.trim()
let parsed
try {
  parsed = JSON.parse(raw)
} catch {
  console.log('回执不是 JSON:', raw.slice(0, 300))
  process.exit(2)
}

const pageUa = String(parsed.pageUa)
const brands = String(parsed.brands)
let serverObj = {}
try { serverObj = JSON.parse(String(parsed.server)) } catch { serverObj = {} }

console.log('目标设备     :', KEY)
console.log('页面 UA      :', pageUa)
console.log('页面 brands  :', brands)
console.log('服务端 UA    :', serverObj.ua ?? '(未收到)')
console.log('服务端 CH-UA :', serverObj.chUa ?? '(未收到)')
const ch = serverObj.ch ?? {}
for (const k of ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']) {
  const h = ch[k] ?? { present: false }
  console.log(`  ${k.padEnd(20)}:`, h.present ? `发了，值=${JSON.stringify(h.value)}` : '没发')
}
console.log('')

const c1 = pageUa === TARGET_UA
const c2 = !/WebView2/i.test(String(serverObj.chUa ?? '')) && !/WebView2/i.test(brands)
const c3 = KEY === 'ios' ? !/Google Chrome/.test(brands) : true
// BUG-A：UA 与 hints 必须同源。Edge UA 配 Chrome brands 就是缝合身份。
const c4 =
  KEY === 'edge'
    ? /Microsoft Edge/.test(brands) && /Microsoft Edge/.test(String(serverObj.chUa ?? ''))
    : true
// T-272：移动态一个 UA-CH 头都不该出现。真 Safari 一个都不发；
// 我们发空值等于自报「这是仿真器」，比不发更假。
const mobileNoCh = ch['sec-ch-ua']?.present || ch['sec-ch-ua-mobile']?.present || ch['sec-ch-ua-platform']?.present
const c5 = KEY === 'edge' ? true : !mobileNoCh

console.log('判据 1 页面 UA 与目标一致      :', c1 ? 'PASS' : 'FAIL')
console.log('判据 2 hints 不含 WebView2     :', c2 ? 'PASS' : 'FAIL')
console.log('判据 3 iOS 不报 Chrome 品牌    :', c3 ? 'PASS' : 'FAIL')
if (KEY === 'edge') {
  console.log('判据 4 Edge UA 配 Edge hints   :', c4 ? 'PASS' : 'FAIL')
}
if (KEY !== 'edge') {
  console.log('判据 5 移动态不发 UA-CH 头     :', c5 ? 'PASS' : 'FAIL')
}
process.exit(c1 && c2 && c3 && c4 && c5 ? 0 : 1)
