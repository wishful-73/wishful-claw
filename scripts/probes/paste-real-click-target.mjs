// 诊断三：`.dsu-plate` 到底是不是真的拦住了鼠标。
//
// 上一轮 elementFromPoint 命中 dsu-plate（1440×940，pointer-events:auto），
// 但它是壳/插件注入的背景层，正常情况下应当是 pointer-events:none 垫在最底下。
// elementFromPoint 在「窗口被隐藏 / 合成器暂停」时可能给出与真实命中不一致的结果，
// 因此这里改用 CDP 真实鼠标事件（走浏览器真实命中测试），在 document 上记下
// 实际收到 click 的元素，作为唯一判据。
const PORT = Number(process.env.CDP_PORT || 9334)
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) { console.error('没有 page target'); process.exit(3) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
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

await evalJs(`(() => {
  window.__hit = [];
  if (!window.__hitArmed) {
    window.__hitArmed = true;
    for (const type of ['mousedown', 'click']) {
      document.addEventListener(type, (e) => {
        const t = e.target;
        window.__hit.push({
          type,
          tag: t ? t.tagName : null,
          cls: t ? String(t.className).slice(0, 80) : null,
          inEditor: t ? !!t.closest?.('.composer-editor-content') : false
        });
      }, true);
    }
  }
  window.__hit.length = 0;
  return 'armed';
})()`)

const box = await evalJs(`(() => {
  const el = document.querySelector('.composer-editor-content');
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(12, r.height / 2)) };
})()`)

await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
await new Promise((r) => setTimeout(r, 300))

const out = await evalJs(`(() => {
  const a = document.activeElement;
  return {
    events: window.__hit.slice(),
    active: a ? { tag: a.tagName, cls: String(a.className).slice(0, 60), editable: a.isContentEditable === true } : null
  };
})()`)

console.log(JSON.stringify({ point: box, ...out }, null, 2))
ws.close()
process.exit(0)
