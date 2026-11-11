// 判定实验：连建 8 个 pane（不 eval），看 add_child 是否会挂。
// 再加 4 轮「建 + eval + 关」，看 eval 是否把后续 create 拖挂。
const CDP = process.argv[2] ?? '9334'
const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()

async function openCdp(t) {
  const socket = new WebSocket(t.webSocketDebuggerUrl)
  const waits = new Map()
  let n = 0
  socket.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    const w = waits.get(m.id)
    if (w) {
      waits.delete(m.id)
      w(m)
    }
  })
  await new Promise((r) => socket.addEventListener('open', r))
  return {
    send: (method, params = {}) =>
      new Promise((res) => {
        const id = ++n
        waits.set(id, res)
        socket.send(JSON.stringify({ id, method, params }))
      }),
    close: () => socket.close()
  }
}
const withTimeout = (p, ms, label) =>
  Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT ${ms}ms @ ${label}`)), ms))
  ])

let main = null
for (const t of list.filter((x) => x.type === 'page')) {
  const c = await openCdp(t)
  const r = await withTimeout(
    c.send('Runtime.evaluate', {
      expression: 'typeof window.api === "object" && typeof window.__TAURI_INTERNALS__ === "object"',
      returnByValue: true
    }),
    5000,
    'probe'
  )
  if (r.result?.result?.value === true && !main) main = { target: t, cdp: c }
  else c.close()
}
if (!main) {
  console.error('没找到主窗口')
  process.exit(2)
}
const { cdp } = main

async function bridge(channel, payload, ms = 12000) {
  const expr = `(async () => { try {
    const v = await window.__TAURI_INTERNALS__.invoke('bridge_invoke', { channel: ${JSON.stringify(channel)}, payload: ${JSON.stringify(payload)} })
    return JSON.stringify({ ok: true, v })
  } catch (e) { return JSON.stringify({ ok: false, e: String(e) }) } })()`
  const t0 = Date.now()
  try {
    const r = await withTimeout(
      cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      ms,
      channel
    )
    if (r.result?.exceptionDetails) return { ms: Date.now() - t0, err: r.result.exceptionDetails.text }
    return { ms: Date.now() - t0, v: r.result?.result?.value }
  } catch (e) {
    return { ms: Date.now() - t0, err: e.message }
  }
}

const mk = (tag, i) => `${tag}-${i}-${Date.now().toString(36).slice(-4)}`
const CRE = (id, url) => ({
  id,
  url: url ?? 'about:blank',
  x: 0,
  y: 0,
  width: 600,
  height: 400,
  userAgent: ''
})

console.log('── A 组：连建 8 个（每次都 close，不 eval）──')
for (let i = 1; i <= 8; i++) {
  const id = mk('a', i)
  const c = await bridge('pane:create', CRE(id), 12000)
  const cl = c.err ? null : await bridge('pane:close', { id }, 12000)
  console.log(
    `  #${i} create=${String(c.ms).padStart(5)}ms ${c.err ? 'ERR ' + c.err : 'ok'}` +
      (cl ? `  close=${cl.ms}ms` : '')
  )
  if (c.err) {
    console.log('  → create 挂了，A 组中止')
    break
  }
}

console.log('\n── B 组：4 轮 create + eval + close ──')
for (let i = 1; i <= 4; i++) {
  const id = mk('b', i)
  const c = await bridge('pane:create', CRE(id), 12000)
  if (c.err) {
    console.log(`  #${i} create=ERR ${c.err} → 中止`)
    break
  }
  const e = await bridge('pane:eval-async', { id, script: '1+1', requestId: `${id}:e` }, 12000)
  const cl = await bridge('pane:close', { id }, 12000)
  console.log(
    `  #${i} create=${c.ms}ms eval=${e.ms}ms(${e.err ? 'ERR ' + e.err : 'ok'}) close=${cl.ms}ms`
  )
}

console.log('\n── C 组：再连建 3 个（验证 eval 之后 create 是否还活）──')
for (let i = 1; i <= 3; i++) {
  const id = mk('c', i)
  const c = await bridge('pane:create', CRE(id), 12000)
  const cl = c.err ? null : await bridge('pane:close', { id }, 12000)
  console.log(`  #${i} create=${String(c.ms).padStart(5)}ms ${c.err ? 'ERR ' + c.err : 'ok'}` + (cl ? `  close=${cl.ms}ms` : ''))
  if (c.err) break
}

cdp.close()
console.log('\ndone')
