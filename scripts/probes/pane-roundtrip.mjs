/*
 * 内置浏览器原生子 WebView 闭环：建 → 导航 → 读回 DOM → 隐藏/显示 → 关。
 *
 * ## 为什么必须真验
 *
 * 渲染层的「内置浏览器」和「免费对话」都是 `<webview>` 自定义元素，
 * 而 WebView2 没有对应物 —— `document.createElement('webview')` 在 Tauri 里
 * 只是个空的 HTMLElement，**什么也不渲染**（`pane.rs:7-9` 的实测记录）。
 *
 * 真正撑起来的是 `pane:*` 通道 + `Window::add_child`。
 * 这条链路断了不会报错：`browser:emulation-status` 照样返回、面板照样显示地址栏，
 * 只是**网页区域一片空白**。所以判据必须是「从子 WebView 里读回我写进去的标记」。
 *
 * ## 两个必须知道的 API 细节
 *
 * - `pane:eval` 是 **fire-and-forget**，只回 `{id}`。要拿返回值必须用
 *   `pane:eval-async`，结果通过 `pane:event` 事件的 `eval-result` 送回（带 `requestId` 配对）。
 * - `data:` URL 会被拒：`data URLs are not supported without the 'webview-data-url' feature`。
 *   真实用途（内置浏览器、预览）走的是 http/file，所以用临时 `file://` 文件验。
 *
 * ## 安全设计
 *
 * - 临时 HTML 写在 `%TEMP%`，用完删除；不访问网络；
 * - 面板尺寸给小（320×200），不挡视线；
 * - 结尾无条件 close，并复查 `paneCount` 回到起点。
 *
 * 跑法：node scripts/probes/pane-roundtrip.mjs [--port 9334]
 */
import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口')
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
await send('Runtime.enable')

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

async function invoke(ch, args) {
  const out = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  return out ?? { ok: false, e: '无返回' }
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}

const mark = '__probe_pane_' + Date.now().toString(36)
const paneId = 'probe-pane-1'
const tmpHtml = join(process.env.TEMP ?? '.', '__pane_probe_' + process.pid + '.html')
writeFileSync(
  tmpHtml,
  `<!doctype html><html><head><meta charset="utf-8"><title>${mark}</title></head>` +
    `<body><h1 id="t">${mark}</h1></body></html>`,
  'utf8'
)
const url = pathToFileURL(tmpHtml).href

const paneCount = async () => {
  const d = await invoke('diagnostics:memory', null)
  return d?.v?.paneCount
}

// polyfill 是否注册成自定义元素。
//
// ⚠ 不能查 `customElements.get('webview')`：`webview` 是**非法自定义元素名**
// （自定义元素名必须含 `-`），直接 define 会抛 SyntaxError 让整个 shim 失效。
// shim 的真实做法是注册 `wishful-webview` + 给 `Document.prototype.createElement`
// 打别名（`api-shim.js:1027-1068`）。所以这里要顺着别名查。
const elementProbe = await evalJs(`(function(){
  const viaAlias = document.createElement('webview')
  return JSON.stringify({
    defined: typeof customElements.get('wishful-webview'),
    aliasTag: viaAlias && viaAlias.tagName,
    srcSupport: 'src' in viaAlias,
    execSupport: typeof viaAlias.executeJavaScript
  })
})()`)
const el = JSON.parse(elementProbe ?? '{}')
check(el.defined === 'function', 'wishful-webview 已注册', `typeof = ${el.defined}`)
check(el.aliasTag === 'WISHFUL-WEBVIEW', 'createElement("webview") 别名生效', `tagName = ${el.aliasTag}`)
check(el.execSupport === 'function', '元素带 executeJavaScript', `typeof = ${el.execSupport}`)

const before = await paneCount()
console.log(`起始 paneCount = ${before}`)

// ── 1. 建 ─────────────────────────────────────────────
const created = await invoke('pane:create', {
  id: paneId,
  url,
  x: 40,
  y: 40,
  width: 320,
  height: 200,
})
check(
  created?.ok && created.v?.created === true,
  'pane:create 成功',
  JSON.stringify(created?.v ?? created?.e)?.slice(0, 120)
)
const afterCreate = await paneCount()
check(afterCreate === before + 1, 'paneCount +1', `${before} → ${afterCreate}`)

// ── 2. 导航状态：url 由子 WebView 自己报 ────────────────
await sleep(1500)
const navState = await invoke('pane:nav-state', { id: paneId })
check(
  String(navState?.v?.url ?? '').includes('__pane_probe_'),
  '子 WebView 自己报出目标 url',
  String(navState?.v?.url ?? navState?.e ?? '').slice(0, 110)
)

// ── 3. 从子 WebView 里读回标记（eval-async + pane:event）──
const requestId = 'req-' + Date.now().toString(36)
const readBack = await evalJs(`(function(){
  return new Promise((resolve)=>{{
    let off = null
    let done = false
    const finish = (out) => {
      if (done) return
      done = true
      try { off && off() } catch {}
      resolve(out)
    }
    const timer = setTimeout(()=>finish({timeout:true}), 4000)
    try {
      off = window.api.on('pane:event', (payload)=>{
        if (!payload || payload.requestId !== ${JSON.stringify(requestId)}) return
        clearTimeout(timer)
        finish({ result: payload.result })
      })
    } catch (e) { clearTimeout(timer); finish({ subscribeError: String(e) }) }
    window.api.invoke('pane:eval-async', {
      id: ${JSON.stringify(paneId)},
      requestId: ${JSON.stringify(requestId)},
      script: 'JSON.stringify({title:document.title,h1:(document.getElementById("t")||{}).textContent})'
    }).catch((e)=>{ clearTimeout(timer); finish({ invokeError: String(e) }) })
  }})
})()`)
const resultText = typeof readBack?.result === 'string' ? readBack.result : JSON.stringify(readBack)
check(resultText.includes(mark), '从子 WebView 里读回写进去的标记', String(resultText)?.slice(0, 140))

// ── 4. 可见性 ─────────────────────────────────────────
const hidden = await invoke('pane:set-visible', { id: paneId, visible: false })
check(hidden?.v?.visible === false, 'pane:set-visible(false) 成功', JSON.stringify(hidden?.v ?? hidden?.e)?.slice(0, 60))
const shown = await invoke('pane:set-visible', { id: paneId, visible: true })
check(shown?.v?.visible === true, 'pane:set-visible(true) 成功', JSON.stringify(shown?.v ?? shown?.e)?.slice(0, 60))

// ── 5. 关 ─────────────────────────────────────────────
const closed = await invoke('pane:close', { id: paneId })
check(closed?.v?.closed === true, 'pane:close 成功', JSON.stringify(closed?.v ?? closed?.e)?.slice(0, 60))

await sleep(500)
const afterClose = await paneCount()
check(afterClose === before, 'paneCount 回到起点', `${before} → ${afterClose}`)
const gone = await invoke('pane:state', { id: paneId })
check(gone?.v?.exists === false, 'pane:state 报不存在', JSON.stringify(gone?.v)?.slice(0, 60))

try {
  unlinkSync(tmpHtml)
} catch {
  /* 临时文件删不掉不影响结论 */
}

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
