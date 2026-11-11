/*
 * T-274 §七 剩下的三只：`BrowserClick` / `BrowserType` / `BrowserScroll`。
 *
 * ## 为什么不走模型，直接打渲染层入口
 *
 * 走 `use_capability` 让模型自己决定点哪儿，回执的成功率取决于页面长什么样、
 * 模型挑哪个选择器 —— 测的是模型不是壳。而这三只的壳侧差异**只在最后那一段
 * 渲染层动作函数**：通道（`browser/tool-request`）、超时、结果编码全是共用的，
 * 已经由 Navigate / GetContent / Snapshot / Evaluate 那五条证明过了。
 *
 * 所以这里搭一个**确定性本地页面**（`data:` URL，不联网、不依赖任何站点），
 * 直接调 `handleNativeBrowserToolRequest`，判据是「动作真的在页面上发生了」：
 *
 *   Click  → 按钮的 click 事件真的触发，页面文本变了
 *   Type   → input 的 value 变成给的文本
 *   Scroll → scrollTop 真的变大
 *
 * ## 安全
 *
 * 页面是 `data:text/html` 内联的，不含外链、不发请求。动作全部作用在那个页面里，
 * 不碰桌面、不碰用户任何窗口。跑完把面板导航到 about:blank 收尾。
 *
 * ## 跑法
 *
 *   node scripts/probes/browser-input-tools.mjs [--port 9334]
 *
 * 退出码：0 = 三条全过 / 1 = 有 FAIL / 2 = CDP 不通
 */
import { createServer } from 'node:http'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let list
try {
  list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
} catch (e) {
  console.error(`CDP ${CDP} 不通：${e.message}`)
  process.exit(2)
}

/** 连一个 CDP target，返回 `send` / `close`。 */
async function openCdp(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  let n = 0
  const waits = new Map()
  // Node 24 的内置 WebSocket（undici）**不认 `ws.onmessage = fn` 属性赋值**：
  // 赋值收不到 message，脚本会静默挂死到外部超时（实测挂了 7 分钟）。
  // 一律 addEventListener。
  socket.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    const w = waits.get(m.id)
    if (w) {
      waits.delete(m.id)
      w(m)
    }
  })
  await new Promise((r) => socket.addEventListener('open', r))
  return {
    send: (method, params = {}) =>
      new Promise((res) => {
        const id = ++n
        waits.set(id, res)
        socket.send(JSON.stringify({ id, method, params }))
      }),
    close: () => socket.close()
  }
}

/**
 * T-280：**必须按内容挑主窗口，不能按 URL 挑。**
 *
 * 内置浏览器 pane 的 url 也可能是 `http://127.0.0.1:5273/`（本探针自己刚把面板
 * 导航到那儿），于是 `/^http:\/\/[^/]+\/?$/` 同时命中两个 target，`find()` 取第一个
 * 很可能取到 **pane**。而 pane 里没有 shim：`window.api` / `window.electron` 都不存在，
 * `import('/src/lib/tools/browser-native-ui.ts')` 会在模块初始化时抛
 * `Cannot read properties of undefined (reading 'ipcRenderer')`
 * （`agent-stream-receiver.ts:32` 直接 `window.electron.ipcRenderer.on`）。
 *
 * 判据用 shim 的两个标志物：主窗口同时有 `window.api` 与 `__TAURI_INTERNALS__`。
 */
async function pickMainWindow(pages) {
  for (const t of pages) {
    const probe = await openCdp(t)
    const r = await probe.send('Runtime.evaluate', {
      expression: `typeof window.api === 'object' && typeof window.__TAURI_INTERNALS__ === 'object'`,
      returnByValue: true
    })
    probe.close()
    if (r.result?.result?.value === true) return t
  }
  return null
}

const page = await pickMainWindow(list.filter((t) => t.type === 'page'))
if (!page) {
  console.error('没找到主窗口（没有同时带 window.api 与 __TAURI_INTERNALS__ 的 page target）')
  process.exit(2)
}

const cdp = await openCdp(page)
const send = cdp.send
await send('Runtime.enable')

/** 在页面上下文里跑一段表达式，返回它的值。 */
async function evalInPage(expression, timeoutMs = 30000) {
  // T-280：`timeoutMs` 原来是**接了不用**的死参数。页面里的工具 handler 只要有一条
  // 路径不 resolve（例如 pane 还没 ready 就一直等），整个探针就永久挂死 ——
  // 实测挂到外部 180s 超时被 kill，连一行输出都拿不回来，等于什么都没测。
  // 现在超时是硬闸：到点判这一步 FAIL，后面继续跑。
  const timer = Promise.withResolvers()
  const t = setTimeout(() => timer.reject(new Error(`CDP 超时 ${timeoutMs}ms`)), timeoutMs)
  let r
  try {
    r = await Promise.race([
      send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }),
      timer.promise
    ])
  } catch (e) {
    return { ok: false, e: `${e.message}（页面里的 Promise 没 resolve）` }
  } finally {
    clearTimeout(t)
  }
  if (r.result?.exceptionDetails) {
    return { ok: false, e: r.result.exceptionDetails.exception?.value ?? r.result.exceptionDetails.text }
  }
  const v = r.result?.result?.value
  if (v === undefined) {
    // T-280：CDP 静默给 `undefined` 会把判据全部变成假 PASS（`res.r?.content` 为
    // undefined ⇒ `JSON.stringify(undefined ?? '')` 是空串 ⇒ 不以 `error:` 开头
    // ⇒ `toolOk` 恒真）。宁可出声。
    return {
      ok: false,
      e: `CDP 返回 undefined（type=${r.result?.result?.type}）表达式：${expression.slice(0, 80)}`
    }
  }
  return { ok: true, v }
}

/**
 * 直接打渲染层的浏览器工具入口。
 *
 * **必须带 `sessionId`**：`executeBrowserNavigate` 用 `openBrowserTab(url, ctx.sessionId, …)`
 * 建 tab，后续 `ensureAttachedWebview` 靠 `getBrowserState(sessionId).url` 找回来。
 * 不带 sessionId 时 tab 挂在 `undefined` 键上，导航本身能成功，但下一个动作会报
 * 「No attached browser view is available」—— 那是**探针漏传参数**，不是产品缺陷。
 * 真实工具调用一定带 sessionId（由 worker 从 run context 填）。
 */
async function callBrowserTool(toolName, input, sessionId) {
  const params = {
    toolName,
    input,
    ...(sessionId ? { sessionId } : {}),
    ...(process.env.PROBE_WORKDIR ? { workingFolder: process.env.PROBE_WORKDIR } : {}),
  }
  const expr = `(async () => {
    try {
      const mod = await import('/src/lib/tools/browser-native-ui.ts')
      const r = await mod.handleNativeBrowserToolRequest(${JSON.stringify(params)})
      return { ok: true, r }
    } catch (e) {
      return { ok: false, e: String(e && e.message ? e.message : e) }
    }
  })()`
  // T-280：`evalInPage` 返回的是 `{ ok, v }`，页面里真正要的结果在 **`v`** 里。
  // 原来直接 `return await evalInPage(expr)`，于是 `toolOk` / `preview` 读的
  // `res.r` 恒为 `undefined`：
  //   `res.r?.isError !== true`（undefined 不等于 true）⇒ 恒真
  //   `JSON.stringify(undefined ?? '')` ⇒ `""` ⇒ 不以 `error:` 开头 ⇒ 恒真
  // **四条判据全是假 PASS** —— 本文件从写出来那天起就没验证过任何东西。
  const outer = await evalInPage(expr)
  if (!outer.ok) return { ok: false, e: outer.e }
  return outer.v
}

/**
 * 判据：`ok` 只说明函数没抛异常，**不代表工具成功** —— 工具的错误是被
 * `handleNativeBrowserToolRequest` 的 catch 转成 `{ isError: true, content }` 返回的。
 * 所以真正的"成功"必须同时看 `r.isError !== true` 且 `content` 里不含 `error:`。
 * （这和 T-274-B 里 `present` 那条假判据是同一类错：把"函数返回了"当成"事情做成了"。）
 */
function toolOk(res) {
  if (!res?.ok) return false
  if (res.r?.isError === true) return false
  const c = res.r?.content
  const text = typeof c === 'string' ? c : JSON.stringify(c ?? '')
  return !/^\s*error:/i.test(text)
}

/** 从回执里抠出可读文本，FAIL 时能直接看见壳报了什么。 */
function preview(res) {
  if (!res?.ok) return res?.e ?? '(no detail)'
  const c = res.r?.content
  const text = typeof c === 'string' ? c : JSON.stringify(c ?? '')
  return text.slice(0, 200)
}

/**
 * 从 `BrowserEvaluate` 回执里取那个数字（T-281）。
 *
 * **不能再用 `preview(...).match(/\d+/)`。** 回执是好几行：
 *
 * ```
 * success: true
 * url: "http://127.0.0.1:10371/"     ← 这里的 127 先出现
 * resultType: string
 * result: 600
 * ```
 *
 * `match(/\d+/)` 取的是**第一个**数字，也就是 URL 里的 `127`。于是
 * 「滚动前」与「滚动后」双双读成 127，断言 `afterY > beforeY` 恒假 ——
 * 页面实际上早就滚到 600 了（回执 `scrollY: 600`、页面几何 `sy: 600`）。
 * 一个坏的量具把修好的功能判成坏的，和 T-280 是同一类错。
 *
 * 只认**行首**的 `result:`，且整个值必须是个数。壳侧的序列化对「看起来像数字的
 * 字符串」有时不加引号（`result: 600`）、有时加（`result: "600"`），两种都收。
 */
function evalNumber(res) {
  if (!res?.ok) return NaN
  const c = res.r?.content
  const text = typeof c === 'string' ? c : JSON.stringify(c ?? '')
  const m = text.match(/^result:\s*"?(-?\d+(?:\.\d+)?)"?\s*$/m)
  return m ? Number(m[1]) : NaN
}

/** 回执全文（不截断），诊断时用。 */
function fullText(res) {
  if (!res?.ok) return res?.e ?? '(no detail)'
  const c = res.r?.content
  return (typeof c === 'string' ? c : JSON.stringify(c ?? '')).replace(/\s+/g, ' ').slice(0, 400)
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}

// ── 0. 搭确定性页面 ─────────────────────────────────────
//
// 三个目标元素，各自留一个可被读回的状态：
//   #btn  点一下就 data-clicked=1、文本变 CLICKED
//   #inp  可被 type 填值
//   #tall 让容器能滚（body 高度 3000px）
const PAGE_HTML = `<!doctype html><html><body style="margin:0;height:3000px">
<div id="out">IDLE</div>
<button id="btn" onclick="this.setAttribute('data-clicked','1');document.getElementById('out').textContent='CLICKED'">BTN</button>
<input id="inp" />
<div id="tall" style="height:3000px">tall</div>
</body></html>`

/**
 * 页面走**本地 HTTP server**，不用 `data:` URL（T-278）。
 *
 * 为什么不用 data:：`pane:state.url` 对 `data:` 页面恒返回空串（页面其实加载了，
 * CDP target 里能看见，读不出来的是回执字段）。判据一旦碰 url 就会误判。
 * 本地 http 页面还有第二个好处：`document.origin` 正常，将来要测 storage/cookie 也顺手。
 */
const pageServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE_HTML)
})
await new Promise((r) => pageServer.listen(0, '127.0.0.1', r))
const DATA_URL = `http://127.0.0.1:${pageServer.address().port}/`

// 固定 sessionId：同一轮里所有动作必须落在同一个会话的同一个 webview 上，
// 否则 `ensureAttachedWebview` 找不回 tab（见 callBrowserTool 的注释）。
const SID = process.env.PROBE_SESSION_ID || `probe-browser-${Date.now().toString(36)}`
console.log(`会话 id：${SID}`)

console.log('0. 搭确定性页面')
const nav = await callBrowserTool('BrowserNavigate', { url: DATA_URL, action: 'goto' }, SID)
check(toolOk(nav), 'BrowserNavigate 打开 data: 页面', toolOk(nav) ? '' : preview(nav))
await sleep(1200)

// 页面真到位了吗 —— 读一条只有这页才有的东西
const probe0 = await callBrowserTool(
  'BrowserEvaluate',
  {
    code: 'return document.getElementById("out") ? document.getElementById("out").textContent : "NO_ELEMENT"',
  },
  SID
)
const outText = preview(probe0)
console.log(`   页面探测：${outText.slice(0, 120)}`)
check(outText.includes('IDLE'), '页面元素读得到（IDLE）', outText.includes('IDLE') ? '' : outText)

// ── 1. BrowserClick ─────────────────────────────────────
console.log('\n1. BrowserClick')
const click = await callBrowserTool('BrowserClick', { selector: '#btn' }, SID)
check(toolOk(click), 'BrowserClick 回执成功', toolOk(click) ? '' : preview(click))
await sleep(400)
const afterClick = await callBrowserTool(
  'BrowserEvaluate',
  {
    code: 'return JSON.stringify({clicked: document.getElementById("btn")?.getAttribute("data-clicked"), out: document.getElementById("out")?.textContent})',
  },
  SID
)
const clickState = preview(afterClick)
console.log(`   点击后页面状态：${clickState.slice(0, 160)}`)
check(
  clickState.includes('CLICKED') || clickState.includes('\\"1\\"') || clickState.includes('"1"'),
  '点击真的在页面上发生了',
  clickState.includes('NO_ELEMENT') ? '元素都不在，页面没导航成功' : ''
)

// ── 2. BrowserType ──────────────────────────────────────
console.log('\n2. BrowserType')
const TYPE_TEXT = 'wishful-type-probe'
const type = await callBrowserTool(
  'BrowserType',
  { selector: '#inp', text: TYPE_TEXT, clear: true },
  SID
)
check(toolOk(type), 'BrowserType 回执成功', toolOk(type) ? '' : preview(type))
await sleep(400)
const afterType = await callBrowserTool(
  'BrowserEvaluate',
  { code: 'return document.getElementById("inp") ? document.getElementById("inp").value : "NO_ELEMENT"' },
  SID
)
const typedValue = preview(afterType)
console.log(`   输入框现在的值：${typedValue.slice(0, 100)}`)
check(typedValue.includes(TYPE_TEXT), '文本真的进了输入框', typedValue === TYPE_TEXT ? '' : `期望含 ${TYPE_TEXT}`)

// ── 3. BrowserScroll ────────────────────────────────────
console.log('\n3. BrowserScroll')
const before = await callBrowserTool('BrowserEvaluate', { code: 'return String(window.scrollY)' }, SID)
const beforeY = evalNumber(before)
console.log(`   滚动前 scrollY = ${Number.isNaN(beforeY) ? '(读不到)' : beforeY}`)
const scroll = await callBrowserTool('BrowserScroll', { direction: 'down', amount: 600 }, SID)
check(toolOk(scroll), 'BrowserScroll 回执成功', toolOk(scroll) ? '' : preview(scroll))
await sleep(600)
const after = await callBrowserTool('BrowserEvaluate', { code: 'return String(window.scrollY)' }, SID)
const afterY = evalNumber(after)
console.log(`   滚动后 scrollY = ${Number.isNaN(afterY) ? '(读不到)' : afterY}`)
// 断言失败时必须给出「能不能滚」的上下文：只报 127→127 分不清
// 「脚本没生效」和「页面压根没得滚」。三个数一起看就有结论。
if (!(afterY > beforeY)) {
  const geo = await callBrowserTool(
    'BrowserEvaluate',
    {
      code: `return JSON.stringify({url: location.href, sh: document.documentElement.scrollHeight, ih: window.innerHeight, max: document.documentElement.scrollHeight - window.innerHeight, sy: window.scrollY})`
    },
    SID
  )
  console.log(`   几何：${fullText(geo)}`)
  console.log(`   回执：${fullText(scroll)}`)
}
check(!Number.isNaN(beforeY) && !Number.isNaN(afterY), 'scrollY 读得到（判据本身可信）', `${beforeY} / ${afterY}`)
check(afterY > beforeY, '页面真的滚动了', `${beforeY} → ${afterY}`)

// ── 收尾 ────────────────────────────────────────────────
await callBrowserTool('BrowserNavigate', { url: 'about:blank', action: 'goto' }, SID)
console.log('\n已把面板导航到 about:blank 收尾')

console.log(`\n== 汇总 ==  失败 ${fail} 条`)
cdp.close()
pageServer.close()
process.exitCode = fail ? 1 : 0
