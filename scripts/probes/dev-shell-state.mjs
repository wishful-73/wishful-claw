// CDP 探针：看 dev 壳当前的真实页面状态。
// 用途：确认渲染层是否活着、当前在什么视图、有没有明显报错。
const PORT = process.argv[2] || '9334'

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const pages = list.filter((t) => t.type === 'page')
  console.log(`页面 ${pages.length} 个`)
  for (const p of pages) {
    console.log(`  [${p.id.slice(0, 8)}] ${p.title}  ${p.url.slice(0, 90)}`)
  }
  const target = pages.find((p) => p.url.includes('index.html')) || pages[0]
  if (!target) return console.log('没有可用页面')

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
  const send = (method, params) =>
    new Promise((res) => {
      const i = ++id
      pending.set(i, res)
      ws.send(JSON.stringify({ id: i, method, params }))
    })

  const expr = `(() => {
    const t0 = performance.now()
    return JSON.stringify({
      url: location.href,
      title: document.title,
      bodyChildren: document.body ? document.body.children.length : -1,
      rootHtmlLen: (document.getElementById('root')?.innerHTML || '').length,
      hasApi: typeof window.api,
      hasInvoke: typeof (window.api && window.api.invoke),
      activeSession: (() => {
        try {
          const s = window.__chatStore
          return s ? 'store-visible' : 'store-hidden'
        } catch { return 'err' }
      })(),
      msgs: document.querySelectorAll('[data-message-id]').length,
      nodes: document.getElementsByTagName('*').length
    })
  })()`
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false })
  const val = r.result?.result?.value
  if (!val) {
    console.log('求值失败:', JSON.stringify(r.result?.exceptionDetails || r.result).slice(0, 400))
  } else {
    console.log('页面状态:', JSON.stringify(JSON.parse(val), null, 2))
  }
  ws.close()
  process.exit(0)
}
main().catch((e) => {
  console.error('探针失败:', e.message)
  process.exit(1)
})
