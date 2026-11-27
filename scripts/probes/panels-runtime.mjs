/*
 * 面板级功能实测：定时任务 / MCP / 终端 / 内置浏览器。
 *
 * 只读面。所有写通道（cron:add、mcp:add、terminal:create、browser:clear-*）一律不碰，
 * 会建记录、开进程、清用户缓存。
 *
 * 跑法：node scripts/probes/panels-runtime.mjs [--port 9334]
 */
const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
// 主窗口的 url 是 dev server 根路径（其它目标是 clipboard.html / launcher.html 等）
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口。当前目标：')
  for (const t of list) console.error(`  [${t.type}] ${t.url}`)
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

async function probe(ch, args, note, opts = {}) {
  // opts.via === 'worker' 表示走 `window.api.workerRequest`（绕壳通道直连 worker），
  // opts.expectFail 表示「未实现是已知且无影响的」，只报不扣分。
  const call =
    opts.via === 'worker'
      ? `window.api.workerRequest(${JSON.stringify(ch)},${JSON.stringify(args ?? {})})`
      : `window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)})`
  const raw = await evalJs(
    `(async()=>{try{const v=await ${call};return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  const msg = raw?.ok
    ? typeof raw.v?.error === 'string'
      ? raw.v.error
      : null
    : raw?.e || raw?.__error || ''
  const unimplemented = /(壳侧没有实现|Unsupported method|not implemented|尚未实现)/i.test(msg || '')
  const desc = raw?.ok
    ? msg
      ? `返回 error: ${msg.slice(0, 60)}`
      : Array.isArray(raw.v)
        ? `数组 ${raw.v.length}`
        : JSON.stringify(raw.v)?.slice(0, 90)
    : `抛错: ${(msg || '无').slice(0, 80)}`
  const ok = opts.expectFail ? true : raw?.ok && !unimplemented
  return { ok, unimplemented, desc, value: raw?.v, note, expectFail: !!opts.expectFail }
}

const groups = [
  [
    '定时任务（自动化页 AutomationPage）',
    [
      ['cron:list', null, '任务列表 —— 面板表格数据源'],
      [
        'db/cron-runs-list',
        { cronId: '__none__', limit: 10, activeRunIds: [] },
        '运行历史 —— AutomationPage 走 workerRequest 直连 worker，不经壳通道',
        { via: 'worker' },
      ],
      [
        'cron:runs',
        null,
        '壳通道版运行历史：渲染层零调用方，明确报未实现属已知范围（cron.rs:57）',
        { expectFail: true },
      ],
    ],
  ],
  [
    'MCP 服务器（Settings → MCP）',
    [
      ['mcp:list', null, '服务器列表'],
      ['mcp:status', null, '连接状态'],
      ['mcp:all-servers-info', null, '聚合信息（含工具数）'],
    ],
  ],
  [
    '终端（TerminalPanel）',
    [
      ['terminal:list', null, '活动终端会话列表'],
      ['terminal:get', { id: '__no_such_terminal__' }, '取单个会话（传不存在 id，回「找不到」即证明通道在）'],
    ],
  ],
  [
    '内置浏览器（设备模拟）',
    [
      ['browser:emulation-status', null, '设备模拟状态'],
    ],
  ],
]

console.log(`页面: ${page.title}  ${page.url}`)
let fail = 0
for (const [title, items] of groups) {
  console.log('')
  console.log(`── ${title} ${'─'.repeat(Math.max(0, 46 - title.length))}`)
  for (const [ch, args, note, opts] of items) {
    const r = await probe(ch, args, note, opts)
    if (!r.ok) fail++
    const mark = r.expectFail ? '·' : r.ok ? '✓' : '✗'
    console.log(`  ${mark} ${ch.padEnd(26)} ${r.desc}`)
    console.log(`      └ ${note}`)
  }
}

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
