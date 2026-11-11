// T-269② 完整验证：chip 前后相邻场景
const port = Number((process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : '9334'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const pages = targets.filter((t) => t.type === 'page')

async function isAppPage(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  const out = await new Promise((res) => {
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) res(d) }
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "typeof __wishfulShell !== 'undefined' || !!customElements.get('wishful-webview')", returnByValue: true } }))
  })
  ws.close()
  return out.result?.result?.value === true
}

let picked = null
for (const p of pages) { if (await isAppPage(p)) { picked = p; break } }
if (!picked) { console.error('找不到 app 主页'); process.exit(3) }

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

async function pressKey(key, code, vk) {
  await cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code })
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code })
}

async function reset() {
  await evalJs(`(function(){
    var root=document.querySelector('.composer-editor-content');
    root.focus();
    var s=window.getSelection(),r=document.createRange();
    r.selectNodeContents(root); s.removeAllRanges(); s.addRange(r);
    document.execCommand('delete',false); return true;
  })()`)
  await sleep(250)
}

async function pasteLong() {
  await evalJs(`(function(){
    var root=document.querySelector('.composer-editor-content');
    root.focus();
    var t=''; for(var i=0;i<100;i++) t+='LINE-'+i+' 填充填充填充填充填充填充填充填充填充。\\n';
    var dt=new DataTransfer(); dt.setData('text/plain',t);
    root.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
    return true;
  })()`)
  await sleep(500)
}

const results = []

// 场景 A：仅 chip，光标在后，退格 -> 删 chip
await reset(); await pasteLong()
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');var c=r2.querySelector('[data-pasted-ref="true"]');
  var s=window.getSelection(),r=document.createRange(); r.setStartAfter(c); r.collapse(true); s.removeAllRanges(); s.addRange(r); r2.focus(); return 1;})()`)
await sleep(200)
await pressKey('Backspace', 'Backspace', 8); await sleep(500)
results.push({ case: 'A_onlyChip_backspace', chips: await evalJs(`document.querySelectorAll('[data-pasted-ref="true"]').length`), dom: await evalJs(`document.querySelector('.composer-editor-content').innerText.slice(0,40)`) })

// 场景 B：文字 + chip，光标在文字末尾（紧贴 chip 左），退格 -> 删文字不删 chip
await reset()
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');r2.focus();document.execCommand('insertText',false,'AB');return 1;})()`)
await sleep(250)
await pasteLong()
const setupB = await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');var c=r2.querySelector('[data-pasted-ref="true"]');
  var prev=c.previousSibling;
  var s=window.getSelection(),r=document.createRange();
  if(prev&&prev.nodeType===3) r.setStart(prev,prev.textContent.length); else r.setStartBefore(c);
  r.collapse(true); s.removeAllRanges(); s.addRange(r); r2.focus();
  return {prevType:prev?prev.nodeName:null,prevText:prev&&prev.nodeType===3?prev.textContent:null};})()`)
await sleep(200)
await pressKey('Backspace', 'Backspace', 8); await sleep(500)
results.push({ case: 'B_textTouchingChip_backspace', setup: setupB, chips: await evalJs(`document.querySelectorAll('[data-pasted-ref="true"]').length`), dom: await evalJs(`document.querySelector('.composer-editor-content').innerText.slice(0,40)`) })

// 场景 C：chip + 文字，光标在文字开头（紧贴 chip 右），退格 -> 应删 chip
await reset(); await pasteLong()
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');r2.focus();var c=r2.querySelector('[data-pasted-ref="true"]');
  var s=window.getSelection(),r=document.createRange(); r.setStartAfter(c); r.collapse(true); s.removeAllRanges(); s.addRange(r); return 1;})()`)
await sleep(150)
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');r2.focus();document.execCommand('insertText',false,'ZZ');return 1;})()`)
await sleep(350)
const setupC = await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');var c=r2.querySelector('[data-pasted-ref="true"]');
  return {chipStill:!!c, dom:r2.innerText.slice(0,40)};})()`)
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');var c=r2.querySelector('[data-pasted-ref="true"]');
  var nx=c.nextSibling; var s=window.getSelection(),r=document.createRange();
  if(nx&&nx.nodeType===3) r.setStart(nx,0); else r.setStartAfter(c);
  r.collapse(true); s.removeAllRanges(); s.addRange(r); r2.focus(); return 1;})()`)
await sleep(200)
await pressKey('Backspace', 'Backspace', 8); await sleep(500)
results.push({ case: 'C_chipThenText_backspace', setup: setupC, chips: await evalJs(`document.querySelectorAll('[data-pasted-ref="true"]').length`), dom: await evalJs(`document.querySelector('.composer-editor-content').innerText.slice(0,40)`) })

// 场景 D：普通文字中间退格，不能被吃掉
await reset()
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');r2.focus();document.execCommand('insertText',false,'HELLO');return 1;})()`)
await sleep(350)
await pressKey('Backspace', 'Backspace', 8); await sleep(450)
results.push({ case: 'D_plainTextBackspace', dom: await evalJs(`document.querySelector('.composer-editor-content').innerText.slice(0,40)`) })

// 场景 E：Delete 键删 chip
await reset(); await pasteLong()
await evalJs(`(function(){var r2=document.querySelector('.composer-editor-content');var c=r2.querySelector('[data-pasted-ref="true"]');
  var s=window.getSelection(),r=document.createRange(); r.setStartBefore(c); r.collapse(true); s.removeAllRanges(); s.addRange(r); r2.focus(); return 1;})()`)
await sleep(200)
await pressKey('Delete', 'Delete', 46); await sleep(500)
results.push({ case: 'E_deleteKeyChip', chips: await evalJs(`document.querySelectorAll('[data-pasted-ref="true"]').length`), dom: await evalJs(`document.querySelector('.composer-editor-content').innerText.slice(0,40)`) })

await reset()
console.log(JSON.stringify(results, null, 2))
ws.close()
