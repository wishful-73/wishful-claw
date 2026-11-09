/*
 * 六主链运行时验证（只读 + 可逆）。
 *
 * 上一版的三个缺陷，这一版全修了：
 *   ① 通道名靠猜。真实情况是**两条不同路径**：
 *        `window.api.invoke('skills:list')`      → IPC 通道（壳侧 handler）
 *        `window.api.workerRequest('db/sessions-list')` → worker 方法（bridge 转发）
 *      把 worker 方法名当 IPC 通道打，必然报「壳侧没有实现」，那是自造的假缺口。
 *   ② 「壳侧没有实现」被我当成 benign 判成通过 —— 等于放宽标准。这一版一律判失败。
 *   ③ 只测 invoke，漏了 workerRequest 这条主干（聊天/会话全走它）。
 *
 * 安全边界：不删、不写、不发消息、不建会话。只调 list / get / read / status。
 *
 * 跑法：node scripts/probes/six-chains-runtime.mjs [--port 9334]
 */
import fs from 'node:fs'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口。现有：', list.map((t) => `${t.title} | ${t.url}`).join('  '))
  process.exit(2)
}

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

function brief(v) {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  if (Array.isArray(v)) return `数组 ${v.length}`
  if (typeof v === 'object') {
    const k = Object.keys(v)
    return `{${k.slice(0, 5).join(',')}${k.length > 5 ? ',…' : ''}}`
  }
  const s = String(v)
  return s.length > 70 ? s.slice(0, 70) + '…' : JSON.stringify(s)
}

const results = []

// 两条入口：invoke（IPC 通道）/ worker（worker 方法）
//   expect: 可选的返回值校验
//   knownDead: 已知死方法/死通道 —— 运行时若报「未实现」属预期，单独记为 SKIP 不算失败
async function probe(kind, chain, name, arg, expect, knownDead = false) {
  const expr =
    kind === 'invoke'
      ? `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(name)}, ${JSON.stringify(arg ?? null)});return {ok:true,value:v}}catch(e){return {ok:false,error:String(e&&e.message?e.message:e)}}})()`
      : `(async()=>{try{const v=await window.api.workerRequest(${JSON.stringify(name)}, ${JSON.stringify(arg ?? {})});return {ok:true,value:v}}catch(e){return {ok:false,error:String(e&&e.message?e.message:e)}}})()`

  const r = await evalJs(expr)
  let ok = false
  let detail = ''
  let dead = false
  // worker 用 { error } 表达失败而不抛异常。只看「没抛异常」会把 Unsupported method 当成通过。
  const softErr =
    r && typeof r === 'object' && r.value && typeof r.value === 'object' &&
    typeof r.value.error === 'string' ? r.value.error : null

  if (!r || typeof r !== 'object') { ok = false; detail = '无返回' }
  else if (softErr) {
    const unimplemented = /壳侧没有实现|Unsupported method|not implemented/i.test(softErr)
    if (knownDead && unimplemented) {
      dead = true
      detail = '【已知死方法，跳过】' + softErr.slice(0, 80)
    } else {
      ok = false
      detail = (unimplemented ? '【入口缺失/软失败】' : '【异常】') + softErr.slice(0, 110)
    }
  } else if (r.ok) {
    if (expect) {
      const verdict = expect(r.value)
      ok = verdict === true || verdict?.ok === true
      detail = (typeof verdict === 'object' && verdict.note) ? verdict.note : brief(r.value)
    } else { ok = true; detail = brief(r.value) }
  } else {
    const e = r.error
    const unimplemented = /壳侧没有实现|Unsupported method|not implemented/i.test(e)
    ok = false
    detail = (unimplemented ? '【入口缺失】' : '【异常】') + e.slice(0, 110)
  }
  results.push({ kind, chain, name, ok, dead, detail })
  const mark = dead ? '–' : ok ? '✓' : '✗'
  console.log(`  ${mark} ${(kind === 'invoke' ? name : 'worker:' + name).padEnd(40)} ${detail}`)
  return r
}

const isArr = (n) => (v) => (Array.isArray(v) ? v.length >= 0 : { ok: false, note: '不是数组: ' + brief(v) })
const hasKeys = (...keys) => (v) =>
  v && typeof v === 'object' && keys.every((k) => k in v) ? true : { ok: false, note: '缺字段: ' + brief(v) }

console.log(`页面: ${page.title}  ${page.url}`)
const env = await evalJs(`({dir: window.api.projectDirName, hasApi: typeof window.api, hasWorkerReq: typeof window.api.workerRequest})`)
console.log('环境:', JSON.stringify(env))
console.log('')

// ── 1. 聊天 / 会话（worker 主干）────────────────
console.log('── 1. 聊天 / 会话（worker 桥）──────────────')
await probe('worker', 'chat', 'db/projects-list', {}, isArr())
await probe('worker', 'chat', 'db/sessions-list', {}, isArr())
await probe('invoke', 'chat', 'agents:list', null)
await probe('invoke', 'chat', 'worker/ping', null)

// ── 2. 记忆 ────────────────────────────────────
console.log('\n── 2. 记忆 ─────────────────────────────────')
await probe('invoke', 'memory', 'prompts:list', null)
// memory/list 是死方法：worker MemoryModule 未注册，渲染层零调用方（见审计文档 §3.2）
await probe('worker', 'memory', 'memory/list', {}, null, true)
await probe('worker', 'memory', 'memory/read', {}, (v) => (v && typeof v.content === 'string' ? true : { ok: false, note: '缺 content: ' + brief(v) }))
await probe('worker', 'memory', 'memory/entries', {}, (v) => (Array.isArray(v?.entries) ? true : { ok: false, note: '缺 entries: ' + brief(v) }))
await probe('worker', 'memory', 'memory/search', { query: 'test', limit: 3 }, (v) => (typeof v?.hits !== 'undefined' ? true : { ok: false, note: '缺 hits: ' + brief(v) }))

// ── 3. Skill ───────────────────────────────────
console.log('\n── 3. Skill ────────────────────────────────')
await probe('invoke', 'skill', 'skills:list', null, isArr())
await probe('invoke', 'skill', 'skills:read', { name: 'create-extension' })
await probe('invoke', 'skill', 'skills:list-files', { name: 'create-extension' })

// ── 4. 插件安装 / 扩展 ─────────────────────────
console.log('\n── 4. 插件安装 / 扩展 ──────────────────────')
await probe('invoke', 'plugin', 'extension:list', null, isArr())
await probe('invoke', 'plugin', 'extension:aggregate-info', null)
await probe('invoke', 'plugin', 'plugin:list', null, isArr())
await probe('invoke', 'plugin', 'plugin:list-providers', null, isArr())
await probe('invoke', 'plugin', 'plugin-asset:catalog', null)

// ── 5. 渠道沟通 ────────────────────────────────
console.log('\n── 5. 渠道沟通 ─────────────────────────────')
const plugins = await probe('invoke', 'channel', 'plugin:list', null, isArr())
const firstId = Array.isArray(plugins?.value) && plugins.value[0]
  ? (plugins.value[0].id || plugins.value[0].pluginId || plugins.value[0].key)
  : null
if (firstId) {
  await probe('invoke', 'channel', 'plugin:status', { id: firstId })
  await probe('invoke', 'channel', 'plugin:settings-get', { id: firstId })
} else {
  console.log('  （plugin:list 没给出可用 id，跳过 status/settings-get）')
}
await probe('invoke', 'channel', 'channel/config-list', null)
await probe('worker', 'channel', 'channel/config-get', { channel: 'feishu' })

// ── 6. MCP ─────────────────────────────────────
console.log('\n── 6. MCP ──────────────────────────────────')
await probe('invoke', 'mcp', 'mcp:list', null, isArr())
const mcpList = await evalJs(`(async()=>{try{return await window.api.invoke('mcp:list', null)}catch(e){return null}})()`)
const mcpId = Array.isArray(mcpList) && mcpList[0] ? (mcpList[0].id || mcpList[0].name) : null
if (mcpId) {
  await probe('invoke', 'mcp', 'mcp:status', { id: mcpId })
  await probe('invoke', 'mcp', 'mcp:all-servers-info', null)
  await probe('invoke', 'mcp', 'mcp:list-tools', { id: mcpId })
} else {
  console.log('  （没有已配 MCP server，运行时层无法验证——这本身是个待办，见文档）')
}

// ── 7. 设置 / 系统 ────────────────────────────
console.log('\n── 7. 设置 / 系统 ──────────────────────────')
await probe('invoke', 'sys', 'settings:get', null)
await probe('invoke', 'sys', 'app:system-info', null)
await probe('invoke', 'sys', 'app:is-development', null)
await probe('invoke', 'sys', 'log:read', { file: null })

// ── 汇总 ──────────────────────────────────────
const deadN = results.filter((r) => r.dead).length
const live = results.filter((r) => !r.dead)
const okN = live.filter((r) => r.ok).length
const failN = live.length - okN
console.log(`\n== 汇总 ==`)
console.log(`  有效探测 ${live.length} 条：通过 ${okN}，失败 ${failN}；已知死方法跳过 ${deadN} 条`)
if (failN) {
  console.log('  失败明细：')
  for (const r of live.filter((x) => !x.ok)) {
    console.log(`    [${r.chain}] ${r.kind === 'invoke' ? r.name : 'worker:' + r.name}: ${r.detail}`)
  }
}
process.exitCode = failN ? 1 : 0

fs.writeFileSync('.wishful-claw/tmp/six-chains-runtime.json', JSON.stringify(results, null, 2), 'utf8')
ws.close()
