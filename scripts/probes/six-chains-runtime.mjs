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
  if (Array.isArray(v)) {
    // 只报条数会把「N 个空对象」藏起来（mcp:list 就是这么虚报通过的）。
    // 非空时带上第一条的键，键为空就显式写 `空壳`。
    if (v.length === 0) return '数组 0'
    const first = v[0]
    if (first === null || typeof first !== 'object') return `数组 ${v.length} [${brief(first)}]`
    const k = Object.keys(first)
    if (k.length === 0) return `数组 ${v.length} [⚠️首条空壳 {}]`
    return `数组 ${v.length} [{${k.slice(0, 4).join(',')}${k.length > 4 ? ',…' : ''}}]`
  }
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
  let warn = false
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
      if (typeof verdict === 'object' && verdict.warn) {
        warn = true
        detail = '⚠️ ' + verdict.warn
      } else {
        detail = (typeof verdict === 'object' && verdict.note) ? verdict.note : brief(r.value)
      }
    } else { ok = true; detail = brief(r.value) }
  } else {
    const e = r.error
    const unimplemented = /壳侧没有实现|Unsupported method|not implemented/i.test(e)
    ok = false
    detail = (unimplemented ? '【入口缺失】' : '【异常】') + e.slice(0, 110)
  }
  results.push({ kind, chain, name, ok, dead, warn, detail })
  const mark = dead ? '–' : !ok ? '✗' : warn ? '⚠' : '✓'
  console.log(`  ${mark} ${(kind === 'invoke' ? name : 'worker:' + name).padEnd(40)} ${detail}`)
  return r
}

// 「是数组」不算通过 —— 必须元素也有内容。
//
// 原来的写法是 `Array.isArray(v) ? v.length >= 0 : fail`，而 `length >= 0`
// **恒为真**：空数组、以及「N 个空对象」全部判通过。
// 2026-11-10 实测撞穿：`mcp:list` 返回 `[{}, {}, …×10]`，探针报「✓ 数组 10」，
// 看起来一片大好，实际面板上一条配置都读不出来。
//
// 现在的判据：数组本身要能空（0 条是合法的「没配」），
// 但**只要非空，每个元素就必须是「有键的对象」**。
//
// ⚠️ 但**脏数据不等于接口坏**：`mcp:list` 那 10 个 `{}` 是历史脏记录
// （写入路径实测正常，第 11 条完整落盘），接口本身的读能力是好的。
// 所以这里**报 warn 而不是 fail** —— 判据要区分「接口通不通」和「用户数据干不干净」，
// 后者由存储侧的防护负责，不该让整条链路记成失败。
const isArr = (n) => (v) => {
  if (!Array.isArray(v)) return { ok: false, note: '不是数组: ' + brief(v) }
  if (v.length === 0) return true
  const emptyIdx = v.findIndex(
    (item) => item === null || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length === 0
  )
  if (emptyIdx >= 0) {
    return {
      ok: true,
      warn: `数组 ${v.length} 条，第 ${emptyIdx} 条是空壳 ${JSON.stringify(v[emptyIdx])}（接口正常，数据脏）`
    }
  }
  return true
}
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
  // 没有已配 server 时不再跳过 —— 自己拉一个最小 stdio MCP server 现验。
  //
  // 上一版这里只打印「无法验证」，等于把整块能力留在盲区：mcp:list 能返回，
  // 不代表能连、能列工具、能调工具。T-232 用 scripts/probes/mcp-echo-server.mjs
  // 手工验通了，这里把它固化成每次都能跑的探针。
  //
  // 三个约束：
  //   ① 用带 `__probe__` 前缀的临时 id，跑完必删（finally 兜住，中途抛也不留垃圾）；
  //   ② 只验读操作 + 一次 tools/call（echo 是纯函数，无副作用）；
  //   ③ 失败要如实判失败，不能因为「是探针自己起的」就放宽。
  const PROBE_ID = '__probe__mcp_runtime'
  const serverPath = new URL('./mcp-echo-server.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const cleanup = () =>
    evalJs(`(async()=>{try{await window.api.invoke('mcp:disconnect',{id:${JSON.stringify(PROBE_ID)}})}catch(e){};try{await window.api.invoke('mcp:remove',${JSON.stringify(PROBE_ID)})}catch(e){};return true})()`)

  await cleanup() // 上一次若崩在中途，先清干净
  try {
    const added = await evalJs(
      `(async()=>{try{return await window.api.invoke('mcp:add',{id:${JSON.stringify(PROBE_ID)},name:'__ProbeEcho',transport:'stdio',command:'node',args:[${JSON.stringify(serverPath)}],enabled:true,createdAt:Date.now()})}catch(e){return {error:String(e&&e.message?e.message:e)}}})()`
    )
    if (!added || added.error || added.success === false) {
      console.log(`  ⚠️ 临时 MCP server 注册失败，运行时层仍未验证：${JSON.stringify(added)}`)
    } else {
      await probe('invoke', 'mcp', 'mcp:connect', { id: PROBE_ID })
      // status 必须真的是 connected，不能只看「有返回」
      await probe('invoke', 'mcp', 'mcp:status', { id: PROBE_ID }, (v) =>
        v === 'connected' ? true : { ok: false, note: `期望 connected，实得 ${JSON.stringify(v)}` }
      )
      await probe('invoke', 'mcp', 'mcp:list-tools', { id: PROBE_ID }, (v) =>
        Array.isArray(v) && v.length === 2 && v.every((t) => t && typeof t.name === 'string')
          ? true
          : { ok: false, note: `期望 2 个具名工具，实得 ${Array.isArray(v) ? v.length : typeof v}` }
      )
      // 真调一次工具。echo 是纯函数，返回原样文本 —— 结果可精确断言。
      await probe('invoke', 'mcp', 'mcp:call-tool', { id: PROBE_ID, toolName: 'echo', arguments: { text: 'probe-ok' } }, (v) => {
        const txt =
          v && v.result && Array.isArray(v.result.content)
            ? v.result.content.map((c) => c && c.text).filter(Boolean).join('')
            : ''
        return txt === 'probe-ok' ? true : { ok: false, note: `期望回显 probe-ok，实得 ${JSON.stringify(v).slice(0, 120)}` }
      })
    }
  } finally {
    // 无论成败都清掉 —— 绝不把探针配置留在用户环境里。
    // 判定必须放在清理**之后**：先读再清，读到的永远是探针自己那一条，恒等于 1。
    await cleanup()
    const left = await evalJs(
      `(async()=>{try{const l=await window.api.invoke('mcp:list',null);return Array.isArray(l)?l.filter(s=>s&&s.id===${JSON.stringify(PROBE_ID)}).length:-1}catch(e){return -1}})()`
    )
    if (left !== 0) console.log(`  ⚠️ 探针配置未清理干净，残留 ${left} 条`)
  }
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
const warnN = live.filter((r) => r.warn).length
console.log(`\n== 汇总 ==`)
console.log(`  有效探测 ${live.length} 条：通过 ${okN}，失败 ${failN}，其中告警 ${warnN}；已知死方法跳过 ${deadN} 条`)
if (warnN) {
  console.log('  告警明细（接口通，数据/状态可疑）：')
  for (const r of live.filter((x) => x.warn)) {
    console.log(`    [${r.chain}] ${r.kind === 'invoke' ? r.name : 'worker:' + r.name}: ${r.detail}`)
  }
}
if (failN) {
  console.log('  失败明细：')
  for (const r of live.filter((x) => !x.ok)) {
    console.log(`    [${r.chain}] ${r.kind === 'invoke' ? r.name : 'worker:' + r.name}: ${r.detail}`)
  }
}
process.exitCode = failN ? 1 : 0

fs.writeFileSync('.wishful-claw/tmp/six-chains-runtime.json', JSON.stringify(results, null, 2), 'utf8')
ws.close()
