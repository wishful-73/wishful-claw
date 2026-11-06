/*
 * T-096 验证：web:fetch-rendered 能不能拿到搜索引擎的真实结果页。
 *
 * 判据不是「没报错」，而是**返回的 HTML 里有没有结果块**：
 * 百度看 `c-container`，GitHub 看结果行。拿不到结果块的 200 页面
 * （验证页、跳转页、空壳页）在这里算失败。
 *
 * 跑法：node scripts/probes/render-fetch-check.mjs
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page 目标，壳没起来？')
  process.exit(2)
}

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
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  if (r.result?.exceptionDetails) {
    return { __exc: (r.result.exceptionDetails.exception?.description ?? '').slice(0, 400) }
  }
  return r.result?.result?.value
}

const invoke = (channel, args) =>
  ev(
    args
      ? `window.electron.ipcRenderer.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args)})`
      : `window.electron.ipcRenderer.invoke(${JSON.stringify(channel)})`
  )

const cases = [
  { engine: 'baidu', url: 'https://www.baidu.com/s?wd=tauri', marker: 'c-container', min: 5 },
  { engine: 'github', url: 'https://github.com/search?q=tauri&type=repositories', marker: 'search-title', min: 1 }
]

let failed = 0
for (const c of cases) {
  const t0 = Date.now()
  const r = await invoke('web:fetch-rendered', { url: c.url, waitMs: 3000 })
  const ms = Date.now() - t0
  if (!r || r.__exc) {
    console.log(`${c.engine}  异常: ${r?.__exc ?? 'undefined'}  (${ms}ms)`)
    failed++
    continue
  }
  if (r.error) {
    console.log(`${c.engine}  error: ${String(r.error).slice(0, 200)}  (${ms}ms)`)
    failed++
    continue
  }
  const html = r.content ?? ''
  const hits = (html.match(new RegExp(c.marker, 'g')) || []).length
  const ok = html.length > 2000 && hits >= c.min
  console.log(
    `${c.engine}  ${ok ? 'PASS' : 'FAIL'}  len=${html.length}  ${c.marker}=${hits}  ${ms}ms`
  )
  if (!ok) failed++
}

// 闸门：非 http(s) 必须被拒
const rejected = await invoke('web:fetch-rendered', { url: 'file:///C:/Windows/win.ini' })
console.log('file:// →', JSON.stringify(rejected))

ws.close()
process.exit(failed ? 1 : 0)
