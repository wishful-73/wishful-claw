// 诊断：探针的鼠标点击到底落在哪个元素上。
// T-562 的探针里 clickEditor 拿不到焦点（focusFallback=true），必须弄清楚是
// ① 坐标算错 / 被浮层挡住，还是 ② 窗口在托盘里本来就收不到鼠标事件。
// 两种结论对应完全不同的处置，不能糊在一起。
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

const before = await evalJs(`(() => {
  const el = document.querySelector('.composer-editor-content');
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + Math.min(12, r.height / 2));
  const hit = document.elementFromPoint(x, y);
  return {
    found: true,
    rect: { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    point: { x, y },
    viewport: { w: window.innerWidth, h: window.innerHeight },
    hitTag: hit ? hit.tagName : null,
    hitClass: hit ? String(hit.className).slice(0, 120) : null,
    hitInsideEditor: hit ? el.contains(hit) || hit === el : false,
    activeBefore: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className).slice(0, 60) : null,
    visibility: document.visibilityState,
    hasFocus: document.hasFocus()
  };
})()`)

const after = await evalJs(`(() => {
  const el = document.querySelector('.composer-editor-content');
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + Math.min(12, r.height / 2));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y }));
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x, clientY: y }));
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
  const a = document.activeElement;
  return { activeAfterSynthetic: a ? a.tagName + '.' + String(a.className).slice(0, 60) : null, isContentEditable: a ? a.isContentEditable === true : null };
})()`)

console.log(JSON.stringify({ before, afterSyntheticClick: after }, null, 2))
ws.close()
process.exit(0)
