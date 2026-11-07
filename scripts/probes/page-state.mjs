// 看一眼当前渲染层到底是什么状态：截屏 + 关键 DOM 文本 + 会话/模型选择状态。
//
// 用法: node scripts/probes/page-state.mjs [port]
// 产物: .wishful-claw/notes/page-state.png
//
// 为什么要有这个：探针失败时最容易犯的错是「猜页面在哪一步」。
// 先看一眼真实画面，比读十个源码文件快。

import fs from 'node:fs'
import path from 'node:path'

const PORT = process.argv[2] || '9334'
const OUT_DIR = path.resolve('.wishful-claw/notes')

async function connect(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const send = (method, params) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)))
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise
    })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400))
    return r.result?.value
  }
  return { send, evaluate, close: () => ws.close() }
}

;(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const { send, evaluate, close } = await connect(PORT)

  const info = await evaluate(`(() => {
    const txt = document.body.innerText
    return JSON.stringify({
      url: location.href,
      title: document.title,
      textLen: txt.length,
      text: txt.slice(0, 1200),
      editors: document.querySelectorAll('[contenteditable="true"]').length,
      sendButtons: [...document.querySelectorAll('button')]
        .filter(b => /发送|send/i.test(b.getAttribute('aria-label') || '') || b.querySelector('svg'))
        .length,
    })
  })()`)
  const o = JSON.parse(info)
  console.log('URL   :', o.url)
  console.log('title :', o.title)
  console.log('编辑器:', o.editors, ' 按钮:', o.sendButtons)
  console.log('\n--- 页面文本（前 1200 字）---\n' + o.text)

  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(OUT_DIR, 'page-state.png')
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
  console.log('\n截屏:', file)

  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
