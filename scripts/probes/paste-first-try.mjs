// T-562 复现：第一次粘贴是否真会丢。
//
// 上一版探针（paste-real.mjs）会先 focus() 并摆好光标，等于替用户把最容易出事的
// 那一步跳过了 —— 它跑出来是「第一次就成功」。这里改成按真实操作顺序来：
//   A 冷启动：页面刚加载完，不点编辑器直接 Ctrl+V
//   B 点一下编辑器，紧接着立刻 Ctrl+V（中间不留时间）
//   C 点编辑器，等 300ms 再 Ctrl+V（对照组：有等待就该成功）
//
// 判据不是「文本有没有变化」这种软标准 —— 每个场景前后都读一次 textContent，
// 并要求粘贴进去的内容**恰好出现一次**。
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = Number(process.env.CDP_PORT || 9334)
const NEEDLE = process.env.PASTE_TEXT || 'PASTE-PROBE-XYZ'

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
let picked = null
for (const t of targets.filter((x) => x.type === 'page')) {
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
    if (ok) { picked = t; break }
  } catch { /* 换下一个 target */ }
}
if (!picked) { console.error('没找到带 .composer-editor-content 的 target'); process.exit(3) }

const ws = new WebSocket(picked.webSocketDebuggerUrl)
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

// 窗口是「隐藏启动」的（壳日志：隐藏启动=true），托盘态下真实鼠标事件打不进
// contenteditable。先试着把窗口提到前台并开焦点模拟；都不行时由 clickEditor 退回
// 程序化聚焦，并在报告里标 focusFallback —— 别让「探针自己没点到」冒充成「粘贴丢了」。
let focusEmulation = false
try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }); focusEmulation = true } catch {}
try { await send('Page.bringToFront') } catch {}

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r?.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r?.result?.value
}

// 粘一个真 Ctrl+V。keyDown Control → rawKeyDown v → keyUp v → keyUp Control
async function realPaste() {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 })
}

async function clickEditor() {
  const box = await evalJs(`(() => {
    const el = document.querySelector('.composer-editor-content');
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(12, r.height / 2)) };
  })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  // 点不中就等于没测：焦点必须真的落进 contenteditable，否则 paste 会落到 body 上，
  // 事件根本不经过 React 的 root 容器，看着「没反应」其实是探针自己的锅。
  //
  // 点完必须等一拍再读 activeElement：编辑器的 focus 走的是 React 的受控渲染，
  // 同步读会拿到 BODY，误判成「点不进去」（实测：直接读是 BODY，等 150ms 就对了）。
  await sleep(150)
  let focused = await evalJs(`(() => { const a = document.activeElement; return !!a && a.isContentEditable === true })()`)
  if (!focused) {
    // 再点一次也算真实用户行为（第一次点在窗口刚激活时）。仍不成就退到程序化聚焦。
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await sleep(150)
    focused = await evalJs(`(() => { const a = document.activeElement; return !!a && a.isContentEditable === true })()`)
  }
  if (!focused) {
    // 托盘隐藏窗口下真实点击拿不到焦点 —— 退到程序化聚焦，照样能测落不落地，
    // 但必须在报告里留下标记，证明这一轮不是「真实点击」场景。
    await evalJs(`(() => {
      const el = document.querySelector('.composer-editor-content');
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    })()`)
    focused = await evalJs(`(() => { const a = document.activeElement; return !!a && a.isContentEditable === true })()`)
    if (!focused) throw new Error('点击与程序化聚焦都没把焦点送进编辑器，本次结果不可信')
    focusFallback = true
  }
}

// 清空：走键盘（全选 + 删除），不动 innerHTML —— 直接改 innerHTML 会让受控状态错位，
// 复现出来的就不是用户那个问题了。
async function clearViaKeyboard() {
  await clickEditor()
  // 光发 Ctrl+A 的按键事件并不会选中 —— 必须带上 commands，否则 Delete 只吃掉一个字符
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, commands: ['delete'] })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
  await sleep(200)
  const left = await evalJs(`document.querySelector('.composer-editor-content').textContent.trim().length`)
  if (left !== 0) throw new Error(`清空失败，残留 ${left} 字，本次结果不可信`)
}

// 在 window 上（冒泡末端）记日志，才能看到 React 处理完之后 defaultPrevented 的真值
async function armLogger() {
  await evalJs(`(() => {
    window.__p562 = window.__p562 || [];
    if (!window.__p562armed) {
      window.__p562armed = true;
      window.addEventListener('paste', (e) => {
        window.__p562.push({
          plainLen: e.clipboardData ? (e.clipboardData.getData('text/plain') || '').length : -1,
          htmlLen: e.clipboardData ? (e.clipboardData.getData('text/html') || '').length : -1,
          prevented: e.defaultPrevented,
          composed: e.isComposing === true
        });
        setTimeout(() => { const last = window.__p562[window.__p562.length - 1]; if (last) last.preventedAfter = e.defaultPrevented }, 0);
      }, false);
    }
    window.__p562.length = 0;
    return 'armed';
  })()`)
}

async function readText() {
  return evalJs(`(() => {
    const root = document.querySelector('.composer-editor-content');
    return { text: root.textContent.trim(), log: window.__p562.slice() };
  })()`)
}

function countOccurrences(haystack, needle) {
  let n = 0, i = 0
  while ((i = haystack.indexOf(needle, i)) !== -1) { n++; i += needle.length }
  return n
}

const report = {}
let focusFallback = false

// ── 场景 C：点一下，等 300ms 再粘（对照） ──
await armLogger()
await clearViaKeyboard()
await sleep(300)
await realPaste()
await sleep(600)
{
  const r = await readText()
  report.C_slow = { ...r, hits: countOccurrences(r.text, NEEDLE) }
}

// ── 场景 B：点一下，立刻粘（不留时间） ──
await armLogger()
await clearViaKeyboard()
await realPaste() // 紧接点击，没有任何等待
await sleep(600)
{
  const r = await readText()
  report.B_click_then_paste = { ...r, hits: countOccurrences(r.text, NEEDLE) }
}

// ── 场景 B2：同样的操作再来一次（用户说的「第二次就好了」） ──
await armLogger()
await realPaste()
await sleep(600)
{
  const r = await readText()
  report.B2_second_paste = { ...r, hits: countOccurrences(r.text, NEEDLE) }
}

// ── 场景 A：离开编辑器（blur 到 body）后直接粘 ──
await armLogger()
await evalJs(`(() => { document.querySelector('.composer-editor-content').blur(); document.body.focus(); return 'blurred'; })()`)
await sleep(200)
await realPaste()
await sleep(600)
{
  const r = await readText()
  report.A_blurred = { ...r, hits: countOccurrences(r.text, NEEDLE) }
}

console.log(JSON.stringify({ focusEmulation, focusFallback, ...report }, null, 2))
ws.close()
process.exit(0)
