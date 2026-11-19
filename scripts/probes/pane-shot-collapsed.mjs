// T-410 P3：重放「收起右栏 → 截图」这条事故路径，把偶发变成可统计的 N 次里崩几回。
//
// 事故原始四步（用户 2026-11-19 13:58）：内置浏览器打开外网页面 → 收起右侧面板 →
// 调浏览器截图 → **所有后端进程全灭，只剩壳**。
//
// 这里不去调用完整工具链（那要经过模型/worker），而是直接调 `<webview>` 元素上的
// `capturePage()` —— shim 把它翻译成 `pane:capture`，**和工具走的是同一条通道、
// 同一个 CDP 调用**。少绕的那几层只是「谁发起」，不影响被观测的行为。
//
// 两种把面板「收起」的模式：
//   --mode dom     直接把面板容器宽度压到 0（几何等价，不依赖按钮选择器）
//   --mode button  点右栏头部那个 aria-label=Close 的按钮（更真，但选择器可能随 UI 变）
//
// 判据口径：
//   · 回执 = 拿到 {data,width,height} 且 width>0；
//   · 超时 = 8 秒内没回执（R2 的死锁就长这样）；
//   · 断连 = CDP 或页面在调用中途没了（R1 的进程崩溃就长这样）。
//
// 为什么选择器写 'webview, wishful-webview'：渲染层写的是 Electron 的 `<webview>`，
// 但 WebView2 里 `webview` **不是合法的自定义元素名**（必须含 `-`），shim 实际注册的是
// `wishful-webview`（api-shim.js:1431），`document.createElement('webview')` 被重定向过去。
// 只查 'webview' 会在 Tauri 壳里恒为空，探针直接报「面板没开」—— 第一版就是这么误报的。
//
// 用法（dev 壳起来后，先开内置浏览器面板并导航到一个页面再跑）：
//   node scripts/probes/pane-shot-collapsed.mjs                 # 6 轮，dom 模式
//   node scripts/probes/pane-shot-collapsed.mjs --rounds 20
//   node scripts/probes/pane-shot-collapsed.mjs --mode button
//   node scripts/probes/pane-shot-collapsed.mjs --restore       # 每轮截完把面板恢复，用于对照
//
// 退出码：0 = 全部拿到回执；1 = 有失败（超时/断连/空图）；3 = 环境不满足（CDP 不通 / 没有 webview）

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(`--${name}`)

const port = Number(argOf('port', '9334'))
const rounds = Number(argOf('rounds', '6'))
const mode = argOf('mode', 'dom')
const restore = has('restore')
const shotTimeoutMs = Number(argOf('timeout', '8000'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page =
  targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1')) ||
  targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`[p3] CDP :${port} 上没有 page 目标（dev 壳起了吗？端口是 9334）`)
  process.exit(3)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP websocket 连不上')), { once: true })
})

let seq = 0
const pending = new Map()
let disconnected = false

ws.addEventListener('message', (e) => {
  let msg
  try {
    msg = JSON.parse(e.data)
  } catch {
    return
  }
  if (msg.id && pending.has(msg.id)) {
    const { resolve, timer } = pending.get(msg.id)
    pending.delete(msg.id)
    clearTimeout(timer)
    resolve(msg)
  }
})
ws.addEventListener('close', () => {
  disconnected = true
})

function send(method, params = {}, timeoutMs = 15000) {
  if (disconnected) return Promise.resolve({ __disconnected: true })
  return new Promise((resolve) => {
    const id = ++seq
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        resolve({ __timeout: true })
      }
    }, timeoutMs)
    pending.set(id, { resolve, timer })
    try {
      ws.send(JSON.stringify({ id, method, params }))
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      resolve({ __disconnected: true })
    }
  })
}

/** 在页面里求值，返回反序列化后的值（异常时给 {__error}）。 */
async function evalInPage(expression, timeoutMs = shotTimeoutMs + 4000) {
  const r = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    timeoutMs
  )
  if (r.__disconnected) return { __disconnected: true }
  if (r.__timeout) return { __timeout: true }
  const res = r.result || {}
  if (res.exceptionDetails) {
    return { __error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面异常' }
  }
  return res.result?.value
}

console.log(`[p3] 目标 ${page.url}`)
console.log(`[p3] 模式 ${mode}，${rounds} 轮，每轮超时 ${shotTimeoutMs}ms${restore ? '（每轮恢复面板）' : ''}`)

// 前置检查：面板里得有 <webview>，而且它得已经带过 URL（shim 没 url 就不建窗）
const pre = await evalInPage(`
  (() => {
    const wv = document.querySelector('webview, wishful-webview')
    if (!wv) return { ok: false, why: '页面上没有 <webview> 元素（内置浏览器面板没开？）' }
    const r = wv.getBoundingClientRect()
    return {
      ok: true,
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      hasCapture: typeof wv.capturePage === 'function',
      src: wv.getAttribute('src') || wv.src || ''
    }
  })()
`)
if (!pre || !pre.ok) {
  console.error(`[p3] 环境不满足：${pre?.why || pre?.__error || '未知'}`)
  process.exit(3)
}
console.log(`[p3] webview rect=${JSON.stringify(pre.rect)} capturePage=${pre.hasCapture} src=${String(pre.src).slice(0, 80)}`)
if (!pre.hasCapture) {
  console.error('[p3] <webview> 上没有 capturePage —— shim 没挂上，这条探针没意义')
  process.exit(3)
}

// 收起 / 恢复：dom 模式直接改几何，button 模式点按钮。
// 选最内层那个「宽度>0 且是 flex 子项」的祖先容器：改它，子元素 natural 宽度随之归零，
// 跟用户拖到最窄/收起时的布局结果一致（shim 只看 getBoundingClientRect）。
const collapseScript = `
  (() => {
    const wv = document.querySelector('webview, wishful-webview')
    if (!wv) return 'no-webview'
    let el = wv.parentElement
    let target = null
    while (el && el !== document.body) {
      const r = el.getBoundingClientRect()
      if (r.width > 40) { target = el; break }
      el = el.parentElement
    }
    if (!target) return 'no-target'
    if (!target.__t410Orig) {
      target.__t410Orig = { width: target.style.width, flex: target.style.flex, minWidth: target.style.minWidth }
    }
    target.style.width = '0px'
    target.style.minWidth = '0px'
    target.style.flex = '0 0 0px'
    target.style.overflow = 'hidden'
    return 'collapsed:' + target.className.toString().slice(0, 40)
  })()
`

const restoreScript = `
  (() => {
    const wv = document.querySelector('webview, wishful-webview')
    if (!wv) return 'no-webview'
    let el = wv.parentElement
    while (el && el !== document.body) {
      if (el.__t410Orig) {
        el.style.width = el.__t410Orig.width
        el.style.flex = el.__t410Orig.flex
        el.style.minWidth = el.__t410Orig.minWidth
        el.style.overflow = ''
        delete el.__t410Orig
        return 'restored'
      }
      el = el.parentElement
    }
    return 'no-restore-target'
  })()
`

const clickCollapseScript = `
  (() => {
    const btns = [...document.querySelectorAll('button')]
    const hit = btns.find((b) => {
      const label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')
      return /close|收起|collapse/i.test(label)
    })
    if (!hit) return 'no-button'
    hit.click()
    return 'clicked'
  })()
`

const shotScript = (timeout) => `
  (() => {
    const wv = document.querySelector('webview, wishful-webview')
    if (!wv) return Promise.reject(new Error('no webview'))
    const r = wv.getBoundingClientRect()
    const rectBefore = { w: Math.round(r.width), h: Math.round(r.height) }
    const started = performance.now()
    return Promise.race([
      wv.capturePage().then((img) => {
        const size = img && typeof img.getSize === 'function' ? img.getSize() : { width: 0, height: 0 }
        const url = img && typeof img.toDataURL === 'function' ? img.toDataURL() : ''
        return {
          ok: !(img && img.isEmpty && img.isEmpty()),
          rect: rectBefore,
          size,
          bytes: url ? Math.round((url.length * 3) / 4) : 0,
          ms: Math.round(performance.now() - started)
        }
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('capture-timeout')), ${timeout}))
    ]).catch((e) => ({
      // T-410 护栏 A 生效后，壳会**很快**拒掉零尺寸截图（实测 5~10ms）。
      // 不接住就是一条 Uncaught (in promise)，分不清「壳拒绝」和「真奇怪」。
      rejected: String((e && e.message) || e),
      rect: rectBefore,
      ms: Math.round(performance.now() - started)
    }))
  })()
`

const results = []
for (let i = 1; i <= rounds; i++) {
  console.log(`\n[p3] ── 第 ${i}/${rounds} 轮 ──`)

  const c = mode === 'button'
    ? await evalInPage(clickCollapseScript)
    : await evalInPage(collapseScript)
  console.log(`[p3] 收起：${JSON.stringify(c)}`)
  if (c?.__disconnected) {
    console.log('[p3] 💥 收起过程中 CDP 就断了 —— 现场已丢，请用 P0 取证')
    results.push({ round: i, verdict: 'disconnect-before-shot' })
    break
  }

  // 给 shim 两帧去同步几何（它 30ms 节流，100ms 足够）
  await new Promise((r) => setTimeout(r, 150))

  const shot = await evalInPage(shotScript(shotTimeoutMs), shotTimeoutMs + 6000)
  let verdict
  if (shot?.__disconnected) verdict = 'disconnect'
  else if (shot?.__timeout) verdict = 'cdp-timeout'
  else if (shot?.__error) verdict = /capture-timeout/.test(shot.__error) ? 'shot-timeout' : 'error'
  else if (shot?.rejected) verdict = /收起|尺寸为 0/.test(shot.rejected) ? 'refused-collapsed' : 'shot-error'
  else if (!shot || shot.ok === false || !shot.bytes) verdict = 'empty'
  else verdict = 'ok'

  console.log(`[p3] 截图：${verdict}  ${shot && !shot.__error ? JSON.stringify(shot) : JSON.stringify(shot)}`)
  results.push({ round: i, verdict, detail: shot })

  if (verdict === 'disconnect' || verdict === 'cdp-timeout') {
    console.log('[p3] 💥 通道没了。立刻跑 P0 取证：')
    console.log('     powershell -NoProfile -ExecutionPolicy Bypass -File scripts/probes/pane-shot-crash-forensics.ps1 -Minutes 15 -DataDir %USERPROFILE%\\.wishful-work-dev')
    break
  }

  if (restore) {
    const r = await evalInPage(restoreScript)
    console.log(`[p3] 恢复：${JSON.stringify(r)}`)
    await new Promise((r2) => setTimeout(r2, 150))
  }
}

// ── 汇总 ──────────────────────────────────────────────────────────────────
const tally = {}
for (const r of results) tally[r.verdict] = (tally[r.verdict] || 0) + 1
console.log('\n[p3] ══ 汇总 ══')
console.log(`[p3] 跑了 ${results.length} 轮：` + Object.entries(tally).map(([k, v]) => `${k}=${v}`).join('  '))
const okCount = tally.ok || 0
// T-410 护栏 A 之后，"收起后截图被快速拒掉" 就是**预期行为**，不是失败：
// 它证明「零尺寸不再进入 CDP」，而这个探针的使命正是盯这个分界线。
const refused = tally['refused-collapsed'] || 0
if (okCount === results.length) {
  console.log('[p3] 全部拿到回执 —— 这台机器上没复现。换同事那台跑，或加大 --rounds。')
  process.exit(0)
}
if (okCount + refused === results.length) {
  console.log('[p3] 收起后的每一轮都被壳快速拒掉（refused-collapsed）—— 护栏生效，零尺寸没进 CDP。')
  process.exit(0)
}
console.log('[p3] 有失败项。把这份输出 + P0 的取证报告一起贴进 T-410。')
process.exit(1)
