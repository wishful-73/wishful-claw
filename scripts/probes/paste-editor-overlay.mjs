// 诊断二：`.composer-editor-content` 是否唯一、是否被浮层压住。
// 上一版 hit-test 得到 elementFromPoint → div.dsu-plate（hitInsideEditor=false），
// 有两种完全不同的解释：① 页面里有多个编辑器，querySelector 捞到的是后台那个；
// ② 只有一个，但被一个能接受鼠标事件的浮层盖住 —— 后者是「点不进输入框」的硬 bug，
// 与 T-562 无关，必须单独证实或排除。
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

const out = await evalJs(`(() => {
  const describe = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      cls: String(el.className).slice(0, 80),
      rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity, pointerEvents: cs.pointerEvents
    };
  };
  const editors = [...document.querySelectorAll('.composer-editor-content')];
  const plates = [...document.querySelectorAll('.dsu-plate')];

  // 每个编辑器：自己中心点上压着什么？祖先里有没有 pointer-events:none / 隐藏？
  const editorHits = editors.map((el) => {
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + Math.min(12, r.height / 2));
    const hit = document.elementFromPoint(x, y);
    const chain = [];
    let p = el;
    while (p && p !== document.body) {
      const cs = getComputedStyle(p);
      if (cs.pointerEvents !== 'auto' || cs.display === 'none' || cs.visibility !== 'visible') {
        chain.push({ tag: p.tagName, cls: String(p.className).slice(0, 60), pe: cs.pointerEvents, display: cs.display, vis: cs.visibility });
      }
      p = p.parentElement;
    }
    return {
      self: describe(el),
      point: { x, y },
      hitTag: hit ? hit.tagName : null,
      hitCls: hit ? String(hit.className).slice(0, 80) : null,
      hitIsSelfOrChild: hit ? (hit === el || el.contains(hit)) : false,
      hitAncestorIsEditorChain: hit ? el.parentElement.contains(hit) : false,
      suspiciousAncestors: chain
    };
  });

  return {
    editorCount: editors.length,
    plateCount: plates.length,
    plateSamples: plates.slice(0, 3).map(describe),
    editorHits
  };
})()`)

console.log(JSON.stringify(out, null, 2))
ws.close()
process.exit(0)
