/*
 * MCP **真连接**闭环：加配置 → connect → list-tools → call-tool → disconnect → remove。
 *
 * 和 `mcp-roundtrip.mjs` 的分工：
 *   - roundtrip 只验配置层（`mcp.rs` 自己的 list/add/update/remove，落盘 JSON）
 *   - 本脚本验运行时层（`mcp.rs` 转发到 sidecar → `src/host/mcp/mcp-runtime.ts`），
 *     会真的 spawn 一个 stdio MCP server 子进程
 *
 * 为什么必须真跑：MCP 运行时层曾长期缺失（T-178）。壳侧没实现时，`mcp__*` 工具照样
 * 出现在 agent 的工具清单里，每次调用都失败 —— 只看配置层完全发现不了。
 *
 * 被测 server 是 `scripts/probes/fixtures/probe-mcp-server.mjs`，只注册两个工具：
 * `echo`（前缀 `__probe_echo__`）和 `add`（两数相加）。
 *
 * 安全设计：id 带 `__probe__` 前缀，结尾断开 + 删除 + 复查列表回起点。
 * 跑法：node scripts/probes/mcp-live.mjs [--port 9334]
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const serverScript = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'probe-mcp-server.mjs'
)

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

async function invoke(ch, args) {
  const r = await send('Runtime.evaluate', {
    expression: `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { ok: false, e: ex.exception?.value ?? ex.text }
  return r.result?.result?.value ?? { ok: false, e: '空返回' }
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}
const slice = (v) => JSON.stringify(v)?.slice(0, 160) ?? ''

const probeId = '__probe__mcp_live'

// ── 0. 清残留 ─────────────────────────────────────────
const pre = await invoke('mcp:list', null)
for (const s of Array.isArray(pre?.v) ? pre.v : []) {
  if (String(s?.id ?? '').startsWith('__probe__')) {
    await invoke('mcp:remove', { id: s.id })
    console.log(`清理上一轮残留 ${s.id}`)
  }
}
const before = await invoke('mcp:list', null)
const beforeRows = Array.isArray(before?.v) ? before.v : []
console.log(`起始 mcp:list = ${beforeRows.length} 条`)

// ── 1. 加配置 ─────────────────────────────────────────
const added = await invoke('mcp:add', {
  id: probeId,
  name: '__probe__ live',
  transport: 'stdio',
  command: process.execPath,
  args: [serverScript],
  enabled: true,
})
check(added?.v?.success === true, 'mcp:add 成功', slice(added?.v))

// ── 2. 连 ─────────────────────────────────────────────
const connected = await invoke('mcp:connect', probeId)
check(connected?.v?.success === true, 'mcp:connect 成功', slice(connected?.v))

const status = await invoke('mcp:status', probeId)
const statusVal = status?.v?.status ?? status?.v
check(statusVal === 'connected', 'mcp:status = connected', slice(status?.v))

// ── 3. 工具清单 ───────────────────────────────────────
const tools = await invoke('mcp:list-tools', probeId)
const toolArr = Array.isArray(tools?.v) ? tools.v : Array.isArray(tools?.v?.tools) ? tools.v.tools : []
const toolNames = toolArr.map((t) => t?.name)
check(toolNames.includes('echo'), 'list-tools 含 echo', JSON.stringify(toolNames))
check(toolNames.includes('add'), 'list-tools 含 add', JSON.stringify(toolNames))

// ── 4. 真调工具（硬判据：回来的是 server 里拼的字符串）──
const echoed = await invoke('mcp:call-tool', {
  serverId: probeId,
  toolName: 'echo',
  arguments: { text: 'hello' },
})
const echoText = echoed?.v?.result?.content?.[0]?.text
check(
  echoText === '__probe_echo__:hello',
  'call-tool echo 返回 server 拼的字符串',
  JSON.stringify(echoText)
)

const summed = await invoke('mcp:call-tool', {
  serverId: probeId,
  toolName: 'add',
  arguments: { a: 2, b: 3 },
})
const sumText = summed?.v?.result?.content?.[0]?.text
check(sumText === '5', 'call-tool add 2+3 = 5', JSON.stringify(sumText))

// ── 5. 断开 ───────────────────────────────────────────
const disconnected = await invoke('mcp:disconnect', probeId)
check(disconnected?.v?.success !== false, 'mcp:disconnect 成功', slice(disconnected?.v))
const statusAfter = await invoke('mcp:status', probeId)
const statusAfterVal = statusAfter?.v?.status ?? statusAfter?.v
check(statusAfterVal !== 'connected', '断开后 status 不再是 connected', slice(statusAfter?.v))

// ── 6. 收尾 ───────────────────────────────────────────
const removed = await invoke('mcp:remove', { id: probeId })
check(removed?.v?.success === true, 'mcp:remove 成功', slice(removed?.v))

const after = await invoke('mcp:list', null)
const afterRows = Array.isArray(after?.v) ? after.v : []
check(afterRows.length === beforeRows.length, '列表回到起点', `${beforeRows.length} → ${afterRows.length}`)
check(!afterRows.some((s) => s.id === probeId), '列表里不再出现该 id')

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
