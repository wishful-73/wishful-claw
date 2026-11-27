// DOM 结构探针：找出会话列表 / 消息容器 / 可滚动区的选择器。
//
// 用法: node cdp-probe-dom.mjs [--port 9334]
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const port = (() => {
  const i = process.argv.indexOf('--port')
  return i >= 0 ? process.argv[i + 1] : '9334'
})()

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error('没有 page target')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})

let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 30000)
  })

const EXPR = `(() => {
  const out = {}
  out.url = location.href
  out.nodes = document.getElementsByTagName('*').length
  out.viewport = innerWidth + 'x' + innerHeight

  // 可滚动容器（按计算样式判，不按类名 —— 类名 overflow-y-auto 的实际值是 auto）
  out.scrollables = [...document.querySelectorAll('div')]
    .filter(d => /^(auto|scroll)$/.test(getComputedStyle(d).overflowY) && d.scrollHeight > d.clientHeight + 8)
    .map(d => ({
      cls: (d.className || '').toString().slice(0, 90),
      scrollH: d.scrollHeight, clientH: d.clientHeight,
      scrollTop: Math.round(d.scrollTop),
      dataAttrs: [...d.attributes].filter(a => a.name.startsWith('data-')).map(a => a.name + '=' + a.value.slice(0,40))
    })).slice(0, 12)

  // 带 data-* 的元素，找会话项
  const dataEls = {}
  for (const el of document.querySelectorAll('[data-session-id],[data-testid],[data-index]')) {
    for (const a of el.attributes) {
      if (!a.name.startsWith('data-')) continue
      const k = a.name
      dataEls[k] = (dataEls[k] || 0) + 1
    }
  }
  out.dataAttrCounts = dataEls

  // 会话项候选：可点击 + 有文本 + 重复出现
  const clickables = [...document.querySelectorAll('[role="button"],[role="option"],button,li,a')]
  out.clickableCount = clickables.length

  // 侧栏
  const aside = document.querySelector('aside,nav')
  out.aside = aside ? { cls: (aside.className||'').toString().slice(0,90), nodes: aside.getElementsByTagName('*').length } : null

  return JSON.stringify(out)
})()`

const r = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true, awaitPromise: true })
console.log(JSON.stringify(JSON.parse(r.result.value), null, 2))
ws.close()
