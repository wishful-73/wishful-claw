// T-562 兜底分支的验证：把「第一次 insertHTML 返回 true 但什么都没插」这个
// 失败现场造出来，看 verifyPasteLanded 会不会在一帧后补写。
//
// 为什么必须造：正常路径上 execCommand 是成功的那条，跑正常粘贴只能证明「没退化」，
// 证明不了「失败时能自愈」。造桩是唯一能覆盖那条分支的办法。
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = Number(process.env.CDP_PORT || 9334)
const NEEDLE = process.env.PASTE_TEXT || 'FALLBACK-PROBE-9999'

async function findTarget() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
  for (const t of targets.filter((x) => x.type === 'page')) {
    if (!t.webSocketDebuggerUrl) continue
    try {
      const ws = new WebSocket(t.webSocketDebuggerUrl)
      const ok = await new Promise((resolve) => {
        const timer = setTimeout(() => { try { ws.close() } catch {} ; resolve(false) }, 3000)
        ws.addEventListener('open', () => ws.send(JSON.stringify({
          id: 1, method: 'Runtime.evaluate',
          params: { expression: "!!document.querySelector('.composer-editor-content')", returnByValue: true }
        })))
        ws.addEventListener('message', (ev) => {
          let m; try { m = JSON.parse(ev.data) } catch { return }
          if (m.id !== 1) return
          clearTimeout(timer); try { ws.close() } catch {}
          resolve(m.result?.result?.value === true)
        })
        ws.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
      })
      if (ok) return t
    } catch { /* 下一个 */ }
  }
  return null
}

let target = await findTarget()
if (!target) {
  // HMR 之后窗口可能停在没输入框的页面，先刷新一次再找
  const all = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
  const page = all.find((x) => x.type === 'page' && x.webSocketDebuggerUrl)
  if (!page) { console.error('没有任何 page target'); process.exit(3) }
  const w = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => w.addEventListener('open', r))
  w.send(JSON.stringify({ id: 1, method: 'Page.reload', params: { ignoreCache: false } }))
  await sleep(500)
  try { w.close() } catch {}
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(500)
    target = await findTarget()
  }
}
if (!target) { console.error('刷新后仍然没有带 .composer-editor-content 的 target'); process.exit(3) }

const ws = new WebSocket(target.webSocketDebuggerUrl)
let nextId = 1
const pending = new Map()
const send = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data) } catch { return }
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    if (m.error) reject(new Error(JSON.stringify(m.error)))
    else resolve(m.result)
  }
})
await new Promise((r) => ws.addEventListener('open', r))

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r?.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r?.result?.value
}

async function clickEditor() {
  const box = await evalJs(`(() => {
    const el = document.querySelector('.composer-editor-content');
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(12, r.height / 2)) };
  })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  const focused = await evalJs(`(() => { const a = document.activeElement; return !!a && a.isContentEditable === true })()`)
  if (!focused) throw new Error('点击后焦点没进编辑器')
}

async function clearViaKeyboard() {
  await clickEditor()
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, commands: ['delete'] })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
  await sleep(200)
  const left = await evalJs(`document.querySelector('.composer-editor-content').textContent.trim().length`)
  if (left !== 0) throw new Error(`清空失败，残留 ${left} 字`)
}

async function realPaste() {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 })
}

// 造失败现场：第一次 insertHTML 直接回 true，但不做任何插入
await evalJs(`(() => {
  if (!window.__origExecCommand) window.__origExecCommand = document.execCommand.bind(document);
  window.__pasteStubHits = 0;
  document.execCommand = function (cmd, ui, value) {
    if (cmd === 'insertHTML') { window.__pasteStubHits += 1; return true; }
    return window.__origExecCommand(cmd, ui, value);
  };
  return 'stub installed';
})()`)

await clearViaKeyboard()
await realPaste()
await sleep(1000)

const result = await evalJs(`(() => {
  const text = document.querySelector('.composer-editor-content').textContent.trim();
  return { text, stubHits: window.__pasteStubHits };
})()`)

// 收工：把 execCommand 还原，别让桩留在 dev 里污染后续手工测试
await evalJs(`(() => {
  if (window.__origExecCommand) { document.execCommand = window.__origExecCommand; delete window.__origExecCommand; }
  return 'restored';
})()`)

let hits = 0
for (let i = 0; result.text.indexOf(NEEDLE, i) !== -1; i += NEEDLE.length) hits += 1

console.log(JSON.stringify({
  stubHits: result.stubHits,
  hits,
  text: result.text,
  verdict: hits === 1 ? 'PASS 兜底补写把内容补上了' : hits === 0 ? 'FAIL 内容仍然丢失' : 'FAIL 内容重复插入'
}, null, 2))
ws.close()
process.exit(hits === 1 ? 0 : 1)
