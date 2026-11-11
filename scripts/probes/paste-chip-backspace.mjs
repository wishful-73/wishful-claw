/**
 * T-269②/F：精确复现用户报的那条 —— 「先输入文字，换行，然后粘贴；
 * 按删除键删不掉粘贴的组件」。
 *
 * 与 `probe-t269-bs5.mjs` 的差别：这里**不手工摆光标**。真实编辑器里，
 * 粘贴块插入后会自己把光标放到块后面，如果再手摆一次光标，验的就不是
 * 用户那条路径了。全程只用 `execCommand` / dispatchEvent 走真实交互。
 *
 * 顺带把「粘贴块 + 后面还有文字」也算进来：粘贴完接着打字，光标离开
 * 块边界，再退格回到边界 —— 这是「删不掉」最常见的观感。
 */
const port = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : '9334')

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const pages = targets.filter((t) => t.type === 'page')

async function isAppPage(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  const out = await new Promise((res) => {
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) res(d) }
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "!!customElements.get('wishful-webview')", returnByValue: true } }))
  })
  ws.close()
  return out.result?.result?.value === true
}

let picked = null
for (const p of pages) { if (await isAppPage(p)) { picked = p; break } }
if (!picked) { console.error('找不到 app 主页（dev 没开？）'); process.exit(3) }

const ws = new WebSocket(picked.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let nextId = 1
const pending = new Map()
ws.onmessage = (m) => {
  const d = JSON.parse(m.data)
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) }
}
function cmd(method, params) {
  const id = nextId++
  return new Promise((res) => { pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) })
}
async function evalJs(expr) {
  const r = await cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function pressKey(key, vk) {
  await cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code: key })
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code: key })
}

const SEL = '.composer-editor-content'

async function reset() {
  await evalJs(`(function(){
    var root=document.querySelector('${SEL}');
    root.focus();
    var s=window.getSelection(),r=document.createRange();
    r.selectNodeContents(root); s.removeAllRanges(); s.addRange(r);
    document.execCommand('delete',false); return true;
  })()`)
  await sleep(250)
}

/** 完全走真实交互：打字 → 回车 → 粘贴，光标不给它摆。 */
async function typeNewlinePaste(text) {
  await evalJs(`(function(){document.querySelector('${SEL}').focus();document.execCommand('insertText',false,${JSON.stringify(text)});return 1;})()`)
  await sleep(200)
  await pressKey('Enter', 13)
  await sleep(200)
  await evalJs(`(function(){
    var root=document.querySelector('${SEL}');
    var t=''; for(var i=0;i<60;i++) t+='PASTE-'+i+' 填充填充填充填充填充填充填充填充。\\n';
    var dt=new DataTransfer(); dt.setData('text/plain',t);
    root.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
    return 1;
  })()`)
  await sleep(600)
}

/** 光标此刻的落点，用来判断「退格会先撞到什么」。 */
const selInfo = () => evalJs(`(function(){
  var root=document.querySelector('${SEL}');
  var s=window.getSelection();
  if(!s||s.rangeCount===0) return {none:true};
  var r=s.getRangeAt(0);
  var c=r.startContainer;
  var chip=c.nodeType===1?c.closest('[data-pasted-ref="true"]'):(c.parentElement&&c.parentElement.closest('[data-pasted-ref="true"]'));
  var prev=r.startContainer.nodeType===3?r.startContainer:null;
  return {
    collapsed: s.isCollapsed,
    inChip: !!chip,
    containerType: c.nodeType,
    containerText: (c.textContent||'').slice(0,20),
    offset: r.startOffset,
    prevSibling: (c.previousSibling && c.previousSibling.nodeName) || null
  };
})()`)

const chips = () => evalJs(`document.querySelectorAll('[data-pasted-ref="true"]').length`)
const domText = () => evalJs(`document.querySelector('${SEL}').innerText.slice(0,60)`)

const results = []

// F1：打字 → 回车 → 粘贴 → 直接退格（不摆光标）
await reset(); await typeNewlinePaste('HELLO')
results.push({ case: 'F1_typeNL_paste', chips: await chips(), cursor: await selInfo() })
await pressKey('Backspace', 8); await sleep(500)
results.push({ case: 'F1_after_backspace', chips: await chips(), dom: await domText() })

// F2：同上，但粘贴后再打两个字，让光标离开块边界，再退格两次回到块前
await reset(); await typeNewlinePaste('HELLO')
await evalJs(`(function(){document.querySelector('${SEL}').focus();document.execCommand('insertText',false,'XX');return 1;})()`)
await sleep(300)
const f2before = { chips: await chips(), cursor: await selInfo() }
await pressKey('Backspace', 8); await sleep(300)
await pressKey('Backspace', 8); await sleep(300)
await pressKey('Backspace', 8); await sleep(500)
results.push({ case: 'F2_typeNL_pasteType2_backspace3', before: f2before, chips: await chips(), dom: await domText() })

// F3：粘贴完立刻按退格，连按两次 —— 第一次该删块，第二次该删换行/文字
await reset(); await typeNewlinePaste('HELLO')
await pressKey('Backspace', 8); await sleep(400)
const f3 = { afterFirst: await chips() }
await pressKey('Backspace', 8); await sleep(400)
results.push({ case: 'F3_backspaceTwice', afterFirst: f3.afterFirst, chips: await chips(), dom: await domText() })

await reset()
const pass =
  results.find((r) => r.case === 'F1_after_backspace')?.chips === 0 &&
  results.find((r) => r.case === 'F2_typeNL_pasteType2_backspace3')?.chips === 0 &&
  results.find((r) => r.case === 'F3_backspaceTwice')?.afterFirst === 0 &&
  results.find((r) => r.case === 'F3_backspaceTwice')?.chips === 0

console.log(JSON.stringify(results, null, 2))
console.log('')
console.log('判据（三场景粘贴块都必须被退格删掉）:', pass ? 'PASS' : 'FAIL')
ws.close()
process.exit(pass ? 0 : 1)
