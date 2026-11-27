/*
 * 辅助窗口运行时验证：快捷启动 / 文件搜索 / 插件视图。
 *
 * 只打只读通道。`launcher:launch` / `file-search:query` 这种会真正启动进程或
 * 触发磁盘全盘搜索的，一律不碰。
 */
import fs from 'node:fs'

const port = process.env.WISHFUL_CDP_PORT || '9334'
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) { console.error('没找到主窗口'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) { waits.delete(m.id); w(m) }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

async function ev(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { __thrown: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

async function probe(channel, arg) {
  const expr = `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(arg ?? null)});return {ok:true,value:v}}catch(e){return {ok:false,error:String(e&&e.message?e.message:e)}}})()`
  const r = await ev(expr)
  if (!r || typeof r !== 'object') return { ok: false, detail: '无返回' }
  if (r.ok) {
    const v = r.value
    if (v && typeof v === 'object' && typeof v.error === 'string') {
      return { ok: false, detail: '【软失败】' + v.error.slice(0, 100) }
    }
    return {
      ok: true,
      detail: Array.isArray(v) ? `数组 ${v.length}`
        : v && typeof v === 'object' ? `{${Object.keys(v).slice(0, 5).join(',')}}`
        : JSON.stringify(v),
    }
  }
  const missing = /壳侧没有实现|Unsupported|not implemented/i.test(r.error)
  return { ok: false, detail: (missing ? '【入口缺失】' : '【异常】') + r.error.slice(0, 100) }
}

// 设置→快捷键面板两个 tab 的首个调用，决定面板是否渲染得出来
const CASES = [
  ['快捷启动', 'launcher:get-config', null, '设置→快捷键→快速搜索 tab 首调'],
  ['快捷启动', 'launcher:get-custom-apps', null, '自定义应用列表'],
  ['快捷启动', 'launcher:get-recent', null, '最近使用'],
  ['快捷启动', 'launcher:search', { query: 'note' }, '应用搜索'],
  ['快捷启动', 'launcher:get-everything-status', null, 'Everything 探测状态'],
  ['文件搜索', 'file-search:count', null, '索引计数'],
  ['文件搜索', 'file-search:take-initial-keyword', null, '取初始关键词'],
  ['文件搜索', 'file-search:redetect', null, '重新探测'],
  ['主窗口', 'main-window:get-config', null, '设置→快捷键→主窗口 tab 首调'],
  ['剪贴板', 'clipboard:get-config', null, '设置→快捷键→剪贴板 tab 首调'],
  ['剪贴板', 'clipboard:get-history', null, '历史条目'],
]

const rows = []
for (const [win, channel, arg, note] of CASES) {
  const r = await probe(channel, arg)
  rows.push({ win, channel, note, ...r })
  console.log(`  ${r.ok ? '✓' : '✗'} ${channel.padEnd(34)} ${r.detail}   — ${note}`)
}

// 壳侧窗口清单：能不能真的开出来
console.log('\n── 壳侧已建窗口（Tauri webview windows）────────')
const winInfo = await ev(`(async()=>{
  if (!window.__TAURI__ || !window.__TAURI__.webviewWindow) return 'no __TAURI__'
  try { const all = await window.__TAURI__.webviewWindow.getAllWebviewWindows?.(); return all ? all.map(w=>w.label) : 'no getAllWebviewWindows' }
  catch(e) { return 'ERR '+e }
})()`)
console.log('  ', JSON.stringify(winInfo))

console.log('\n── CDP 现有页面目标 ────────────────────────')
for (const t of list.filter((x) => x.type === 'page')) console.log('  ', (t.title || '').padEnd(22), t.url)

const okN = rows.filter((r) => r.ok).length
console.log(`\n汇总：${okN}/${rows.length} 通过`)
fs.writeFileSync('.wishful-claw/tmp/aux-window-runtime.json', JSON.stringify(rows, null, 2), 'utf8')
ws.close()
