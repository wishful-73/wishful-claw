// 侧栏会话项结构探针。
//
// 目的：找到能点开单个会话的元素，为「切换会话 → 内存是否上涨」压测做准备。
// 用法: node cdp-probe-sidebar.mjs [--port 9334]
const port = (() => {
  const i = process.argv.indexOf('--port')
  return i >= 0 ? process.argv[i + 1] : '9334'
})()

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) { console.error('no page'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout')), 30000)
  })

const EXPR = `(() => {
  const aside = document.querySelector('aside')
  if (!aside) return JSON.stringify({ error: 'no aside' })

  // 找 aside 内所有「看起来像会话项」的节点：有 role/button 语义，或 cursor:pointer 且文本非空
  const cands = [...aside.querySelectorAll('*')].filter(el => {
    const cs = getComputedStyle(el)
    const hasClick = el.onclick !== null || el.getAttribute('role') === 'button' ||
                     el.tagName === 'BUTTON' || el.tagName === 'A'
    const pointer = cs.cursor === 'pointer'
    return (hasClick || pointer) && el.textContent.trim().length > 0
  })

  // 去掉祖先链上的重复：只留最深的那层（父节点文本包含子节点，按节点数增长判定）
  const leaf = cands.filter(el => !cands.some(o => o !== el && el.contains(o)))

  const items = leaf.map((el, i) => ({
    i,
    tag: el.tagName,
    role: el.getAttribute('role'),
    cls: (el.className || '').toString().slice(0, 110),
    text: el.textContent.trim().slice(0, 60),
    dataAttrs: [...el.attributes].filter(a => a.name.startsWith('data-')).map(a => a.name + '=' + a.value.slice(0, 50)),
    childNodes: el.getElementsByTagName('*').length,
    h: Math.round(el.getBoundingClientRect().height)
  }))

  return JSON.stringify({ total: items.length, items: items.slice(0, 25) })
})()`

const r = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true })
console.log(JSON.stringify(JSON.parse(r.result.value), null, 2))
ws.close()
