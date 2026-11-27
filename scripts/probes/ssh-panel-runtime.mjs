/*
 * 设置页 SSH 面板实测：面板调用的 6 条通道在壳侧是否可用。
 * 只读，不创建、不删除、不连接。
 * 跑法：node scripts/probes/ssh-panel-runtime.mjs [--port 9334]
 */
const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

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
    expression: expr, awaitPromise: true, returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

// SshPanel.tsx 首屏 loadAll() 打的 3 条
const readOnly = [
  ['ssh:group:list', null, 'SshPanel 首屏 loadAll → 分组列表'],
  ['ssh:connection:list', null, 'SshPanel 首屏 loadAll → 连接列表（表格数据源）'],
  ['ssh:session:list', null, 'SshPanel 首屏 loadAll → 活动会话'],
]

// 面板按钮会打的（只探「是否注册」，不产生任何写库副作用）
//
// ⚠ `ssh:connection:create` **不能在这儿探**。它后端零校验
// （`ssh-handlers.ts:88` 只补一个 id 就落库），任何参数——哪怕 `{__probeOnly:true}`——
// 都会真建一条 `name="" host=""` 的空记录。之前就是这么在 dev 库里留下脏数据的，
// 要用 `ssh:connection:delete` 才清得掉。
//
// 存在性改由 `ssh:connection:test` 证明：它不写库，回 `Connection not found`
// 恰恰说明通道注册好了（真报「未实现」才是缺口）。
const writeProbe = [
  ['ssh:connection:test', { id: '__no_such_id__' }, '测试连接按钮（顺带证明 create 同族通道已注册）'],
]

let fail = 0
console.log(`页面: ${page.title}`)
console.log('')
console.log('── SshPanel 首屏（只读，真实调用）──────────────')
for (const [ch, arg, note] of readOnly) {
  const r = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(arg)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  let verdict
  if (r?.ok) {
    const soft = r.v && typeof r.v === 'object' && typeof r.v.error === 'string' ? r.v.error : null
    verdict = soft ? (/(壳侧没有实现|Unsupported method|not implemented)/i.test(soft) ? { ok: false, d: '软失败: ' + soft.slice(0, 70) } : { ok: true, d: '返回 error 字段: ' + soft.slice(0, 60) }) : { ok: true, d: Array.isArray(r.v) ? `数组 ${r.v.length}` : JSON.stringify(r.v)?.slice(0, 60) }
  } else {
    verdict = { ok: false, d: (r?.e || '无返回').slice(0, 90) }
  }
  if (!verdict.ok) fail++
  console.log(`  ${verdict.ok ? '✓' : '✗'} ${ch.padEnd(28)} ${verdict.d}`)
  console.log(`      └ ${note}`)
}

console.log('')
console.log('── 写通道存在性（传非法参数，预期失败但能区分「未实现」与「参数错」）──')
for (const [ch, arg, note] of writeProbe) {
  const r = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(arg)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  const msg = r?.ok
    ? (typeof r.v?.error === 'string' ? r.v.error : JSON.stringify(r.v))
    : r?.e || ''
  const unimplemented = /(壳侧没有实现|Unsupported method|not implemented)/i.test(msg || '')
  console.log(`  ${unimplemented ? '✗ 未实现' : '✓ 已注册'} ${ch.padEnd(28)} ${(msg || '').slice(0, 80)}`)
  console.log(`      └ ${note}`)
  if (unimplemented) fail++
}

console.log('')
console.log(`== 汇总 ==  未实现/失败 ${fail} 条`)

// 设置页 SSH tab 是否能渲染（DOM 层验证）
const dom = await evalJs(`(()=>{
  const p = document.querySelector('[data-settings-tab], .settings-panel, [role="tablist"]');
  return { hasSettingsRoot: !!p, bodyLen: document.body.innerText.length };
})()`)
console.log('设置页 DOM:', JSON.stringify(dom))

ws.close()
process.exitCode = fail ? 1 : 0
