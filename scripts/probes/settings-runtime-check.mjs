/*
 * 设置页 + 相关 store 的运行时通道探测。
 * 覆盖 settings-panel-channels.mjs 静态归集出来的、此前未被六主链覆盖的通道。
 * 只读：不创建、不删除、不启动、不连接。
 * 跑法：node scripts/probes/settings-runtime-check.mjs [--port 9334]
 */
const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) { console.error('没找到主窗口'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data); const w = waits.get(m.id)
  if (w) { waits.delete(m.id); w(m) }
}
const send = (method, params = {}) =>
  new Promise((res) => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params })) })

await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlocklistedAPI: true })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

function brief(v) {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  if (Array.isArray(v)) return `数组 ${v.length}`
  if (typeof v === 'object') { const k = Object.keys(v); return `{${k.slice(0, 4).join(',')}${k.length > 4 ? ',…' : ''}}` }
  const s = String(v); return s.length > 60 ? s.slice(0, 60) + '…' : JSON.stringify(s)
}

const results = []
async function probe(chain, arg, note, knownDead = false) {
  const r = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(chain)},${JSON.stringify(arg ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  let ok = false, dead = false, detail = ''
  const soft = r?.ok && r.v && typeof r.v === 'object' && typeof r.v.error === 'string' ? r.v.error : null
  const msg = soft || (r?.ok ? null : r?.e || '无返回')
  if (msg && /(壳侧没有实现|Unsupported method|not implemented)/i.test(msg)) {
    if (knownDead) { dead = true; detail = '已知死通道跳过' }
    else { detail = '【未实现】' + msg.slice(0, 70) }
  } else if (msg) {
    ok = true; detail = '业务错（通道已注册）: ' + msg.slice(0, 60)
  } else if (r?.ok) {
    ok = true; detail = brief(r.v)
  } else { detail = '无返回' }
  results.push({ chain, ok, dead, detail, note })
  console.log(`  ${dead ? '–' : ok ? '✓' : '✗'} ${chain.padEnd(34)} ${detail}`)
  if (note) console.log(`      └ ${note}`)
  return r
}

console.log(`页面: ${page.title}\n`)

console.log('── 浏览器模拟 / App 插件面板（AppPluginPanel.tsx）──────')
await probe('browser:emulation-status', null, 'AppPluginPanel 首屏')
// 这两条 plan.md §三「明确不实施」：WebView2 的 <webview> 协议不支持 cookie 读写，
// 壳技术栈先天差异，不是漏做。判死通道，但见 T-206 —— 按钮还留在界面上。
await probe('browser:clear-cookies', { __probe: true }, '按钮（壳侧有意不实现，见 plan.md §三）', true)
await probe('browser:import-cookies', { __probe: true }, '按钮（壳侧有意不实现，见 plan.md §三）', true)
// 全仓零出现（grep codegraph:asset-status 无结果）。codegraph 已定为归插件管
// （用户 2026-11-09 决策：图谱本身不归我们管），本仓不做这条。
await probe('codegraph:asset-status', null, 'codegraph 归插件，本仓不做', true)

console.log('\n── 渠道扫码（plugin-panel-qr.tsx）──────────────')
await probe('plugin:feishu:install-start', { __probe: true }, '飞书扫码安装')
await probe('plugin:feishu:install-poll', { __probe: true }, '飞书扫码轮询')
await probe('plugin:weixin:login-start', { __probe: true }, '微信登录')
await probe('plugin:weixin:login-wait', { __probe: true }, '微信登录等待')

console.log('\n── 诊断（DiagnosticsPanel.tsx）────────────────')
await probe('diagnostics:memory', null, '诊断→内存面板')

console.log('\n── MCP 运行时（mcp-store.ts 8 条）─────────────')
await probe('mcp:server-info', { id: '__none__' }, 'mcp-store 首屏')
await probe('mcp:all-servers-info', null, 'mcp-store 首屏')
await probe('mcp:connect', { id: '__none__' }, '连接按钮')
await probe('mcp:disconnect', { id: '__none__' }, '断开按钮')

console.log('\n── Skill 写通道（skills-store.ts）─────────────')
await probe('skills:set-enabled', { name: '__none__', enabled: false }, '启用开关')
await probe('skills:add-from-folder', { __probe: true }, '从文件夹添加')
await probe('skills:open-folder', null, '打开目录')

console.log('\n── 扩展写通道（extension-store.ts）────────────')
await probe('extension:update', { __probe: true }, '更新扩展')
await probe('extension:install-from-folder', { __probe: true }, '从文件夹安装')
await probe('extension:open-folder', null, '打开目录')

console.log('\n── 终端（terminal-store.ts）──────────────────')
await probe('terminal:create', { __probe: true }, '新建终端')
await probe('terminal:kill', { __probe: true }, '关闭终端')

console.log('\n── 后台进程（background-process-slice.ts）──────')
// 零调用方：渲染层只有 channels.ts 常量与 messagepack 路由表里有这个名字，
// 没有任何组件 invoke 它。属 T-180 死代码清理范围，不是功能缺口。
await probe('process:list', null, '零调用方死通道（T-180 范围）', true)

console.log('\n── Git（git-store.ts 26 条，抽首屏几条）────────')
await probe('git:status', { workingFolder: '.' }, 'Git 状态')
await probe('git:commit-graph', { workingFolder: '.', limit: 1 }, '提交图')

const live = results.filter((r) => !r.dead)
const okN = live.filter((r) => r.ok).length
const failN = live.length - okN
console.log(`\n== 汇总 ==  有效 ${live.length}：通过 ${okN}，失败 ${failN}；跳过 ${results.filter(r => r.dead).length}`)
if (failN) {
  console.log('  失败明细：')
  for (const r of live.filter((x) => !x.ok)) console.log(`    ${r.chain}: ${r.detail}`)
}
ws.close()
process.exitCode = failN ? 1 : 0
