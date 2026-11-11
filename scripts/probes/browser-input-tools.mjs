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

/** 在页面上下文里跑一段表达式，返回它的值。 */
async function evalInPage(expression, timeoutMs = 60000) {
  const r = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlockedAPI: true,
  })
  if (r.result?.exceptionDetails) {
    return { ok: false, e: r.result.exceptionDetails.exception?.value ?? r.result.exceptionDetails.text }
  }
  return { ok: true, v: r.result?.result?.value }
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
  return await evalInPage(expr)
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
const DATA_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(PAGE_HTML)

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
const beforeY = Number(preview(before).match(/\d+/)?.[0] ?? 0) || 0
console.log(`   滚动前 scrollY = ${beforeY}`)
const scroll = await callBrowserTool('BrowserScroll', { direction: 'down', amount: 600 }, SID)
check(toolOk(scroll), 'BrowserScroll 回执成功', toolOk(scroll) ? '' : preview(scroll))
await sleep(600)
const after = await callBrowserTool('BrowserEvaluate', { code: 'return String(window.scrollY)' }, SID)
const afterY = Number(preview(after).match(/\d+/)?.[0] ?? 0) || 0
console.log(`   滚动后 scrollY = ${afterY}`)
check(afterY > beforeY, '页面真的滚动了', `${beforeY} → ${afterY}`)

// ── 收尾 ────────────────────────────────────────────────
await callBrowserTool('BrowserNavigate', { url: 'about:blank', action: 'goto' }, SID)
console.log('\n已把面板导航到 about:blank 收尾')

console.log(`\n== 汇总 ==  失败 ${fail} 条`)
ws.close()
process.exitCode = fail ? 1 : 0
