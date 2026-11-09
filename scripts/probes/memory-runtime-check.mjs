/*
 * 记忆链路运行时验证。
 *
 * 为什么单独写：`memory/hot-read` 这个方法 **根本不存在**（真实是 `memory/read`）
 * —— 上一版探针猜错方法名，报出来的 `{error:"Unsupported method"}` 是我自己的错，
 * 不是壳的缺口。
 *
 * 同一个坑踩了两次：`memory/list` 也是猜的。renderer 侧只有
 * `memory/read` / `memory/search` / `memory/entries` / `memory/entries-by-status` /
 * `memory/demotion-candidates` 五个方法（`grep memory/ src/renderer/src`），没有 list。
 * 已删 —— 探针报「缺口」之前先证明**真有调用方**。
 *
 * 方法名一律从 `src/renderer/src/stores/chat-store/memory-helpers.ts` 抄，不猜。
 *
 * 只读：read / list / search / entries。不调 write / append / delete。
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
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

// 方法名与参数一律对齐 memory-helpers.ts
const CALLS = [
  ['memory/read', { scope: 'global' }, '热记忆读取（设置→记忆→热记忆 tab）'],
  ['memory/search', { query: 'tauri', limit: 3 }, '记忆检索（FTS）'],
  ['memory/entries', { scope: 'all', limit: 5, offset: 0, order: 'desc' }, '分页条目'],
  ['memory/entries-by-status', { status: 'active', scope: 'all', limit: 5 }, '按状态取条目'],
  ['memory/demotion-candidates', { scope: 'all' }, '降级候选'],
]

const rows = []
for (const [method, params, note] of CALLS) {
  const expr = `(async()=>{try{const v=await window.api.workerRequest(${JSON.stringify(method)}, ${JSON.stringify(params)});return {ok:true,value:v}}catch(e){return {ok:false,error:String(e&&e.message?e.message:e)}}})()`
  const r = await ev(expr)
  let ok = false, detail = ''
  if (!r || typeof r !== 'object') { detail = '无返回' }
  else if (r.ok) {
    // 软失败识别：worker 用 {error: "..."} 表达失败而不抛异常
    const v = r.value
    if (v && typeof v === 'object' && typeof v.error === 'string') {
      ok = false
      detail = '【软失败】' + v.error.slice(0, 90)
    } else {
      ok = true
      detail = Array.isArray(v) ? `数组 ${v.length}`
        : v && typeof v === 'object' ? `{${Object.keys(v).slice(0, 5).join(',')}}`
        : JSON.stringify(v)
      if (v && typeof v === 'object' && typeof v.content === 'string') {
        detail += ` content=${v.content.length}字`
      }
      if (v && typeof v === 'object' && Array.isArray(v.entries)) detail += ` entries=${v.entries.length}`
      if (v && typeof v === 'object' && Array.isArray(v.hits)) detail += ` hits=${v.hits.length}`
      if (v && typeof v === 'object' && Array.isArray(v.sections)) detail += ` sections=${v.sections.length}`
    }
  } else {
    const unimplemented = /Unsupported method|壳侧没有实现|not implemented/i.test(r.error)
    detail = (unimplemented ? '【入口缺失】' : '【异常】') + r.error.slice(0, 110)
  }
  rows.push({ method, ok, detail, note })
  console.log(`  ${ok ? '✓' : '✗'} ${method.padEnd(30)} ${detail}   — ${note}`)
}

const okN = rows.filter((r) => r.ok).length
console.log(`\n记忆链路：${okN}/${rows.length} 通过`)
fs.writeFileSync('.wishful-claw/tmp/memory-runtime.json', JSON.stringify(rows, null, 2), 'utf8')
ws.close()
