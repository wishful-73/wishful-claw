// 渠道运行时实测：在 dev 壳里逐条打渠道相关 IPC，看哪一步断。
// 用法: node scripts/probes/channel-runtime-probe.mjs --port 9334
//
// 为什么需要它：「渠道能不能用」一直被当成需要读 7378 行 channels 代码才能回答的问题，
// 其实从渲染层视角逐条打 IPC 就能定位断点 —— 断了的地方就是必须补的。
// 这条探针只**读**，不改任何配置、不启停任何渠道。

const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && t.url.includes('5273')) ?? targets.find((t) => t.type === 'page')
if (!page) {
  console.error('找不到页面')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
})

let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})

const evaluate = (expression, awaitPromise = false, timeoutMs = 20000) =>
  new Promise((res) => {
    const i = ++id
    const timer = setTimeout(() => {
      pending.delete(i)
      res({ timeout: true })
    }, timeoutMs)
    pending.set(i, (m) => {
      clearTimeout(timer)
      res(m.result ?? {})
    })
    ws.send(JSON.stringify({
      id: i,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise, returnByValue: true }
    }))
  })

/** 打一次 IPC，返回 {ok, value|error}。不抛异常 —— 断了也是结果。 */
async function probe(label, callExpr) {
  const r = await evaluate(`(async () => {
    try { return { ok: true, value: await (${callExpr}) } }
    catch (e) { return { ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) } }
  })()`, true)

  if (r.timeout) {
    console.log(`${label.padEnd(28)} TIMEOUT`)
    return { label, status: 'timeout' }
  }
  const v = r.result?.value
  if (!v) {
    const ex = r.exceptionDetails ? JSON.stringify(r.exceptionDetails).slice(0, 200) : 'no value'
    console.log(`${label.padEnd(28)} EVALFAIL  ${ex}`)
    return { label, status: 'evalfail' }
  }
  if (!v.ok) {
    console.log(`${label.padEnd(28)} THROW     ${v.error}`)
    return { label, status: 'throw', error: v.error }
  }
  const val = v.value
  const brief = typeof val === 'string' ? val.slice(0, 120) : JSON.stringify(val)?.slice(0, 160)
  console.log(`${label.padEnd(28)} OK        ${brief}`)
  return { label, status: 'ok', value: val }
}

console.log('渠道运行时实测（只读，不改配置）\n' + '─'.repeat(76))

const results = []
results.push(await probe('plugin:list', `window.api.invoke('plugin:list')`))
results.push(await probe('plugin:status(第一项)', `window.api.invoke('plugin:status', 'feishu-bot')`))
results.push(await probe('plugin:settings-get', `window.api.invoke('plugin:settings-get')`))
results.push(await probe('plugin:list-providers', `window.api.invoke('plugin:list-providers')`))
results.push(await probe('worker:request channel/config-list', `window.api.invoke('worker:request', { method: 'channel/config-list', params: {} })`))
results.push(await probe('worker/ping', `window.api.invoke('worker:request', { method: 'worker/ping', params: {} })`))

// 渠道配置里有几条、启用了哪些 —— 决定「懒启动」会不会被触发
console.log('\n' + '─'.repeat(76))
const listR = results.find((r) => r.label === 'plugin:list')
if (listR?.status === 'ok' && Array.isArray(listR.value)) {
  const enabled = listR.value.filter((p) => p.enabled)
  console.log(`渠道实例 ${listR.value.length} 条，enabled ${enabled.length} 条`)
  for (const p of listR.value.slice(0, 12)) {
    console.log(`  - ${p.id}  enabled=${p.enabled}  status=${p.status ?? '?'}`)
  }
}

const broken = results.filter((r) => r.status !== 'ok')
console.log('\n' + '─'.repeat(76))
console.log(broken.length === 0 ? '判定：全部通道可达（读路径完整）' : `判定：${broken.length} 条不可达 —— ${broken.map((b) => b.label).join(', ')}`)

ws.close()
process.exit(broken.length === 0 ? 0 : 1)
