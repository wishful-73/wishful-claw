// T-410 第三现场（修正版）：地址是「端口活着、但页面出不来」的那种 —— 例如 `localhost:5273`。
//
// 与 pane-shot-stale-frame.js 的差别：那份测的是「立即失败（DNS）」与「TCP 挂起（不可路由）」，
// 两类都在本机 90~101ms 就拿到了图；用户给的是第三类。
//
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/pane-shot-local-port.js --timeout 90000
//
// 前置：dev 壳起来（CDP 9334）。本脚本自己点「浏览器」按钮开面板。
// 看 stdout 的 JSON：每档的 liveUrl / shotMs / hash / loading，不看退出码。
;(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const fnv = (s) => {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i += 97) {
      h ^= s.charCodeAt(i)
      h = (h * 0x01000193) >>> 0
    }
    return h.toString(16)
  }

  // 1) 开面板（已开则跳过）
  if (!document.querySelector('webview, wishful-webview')) {
    const entry = [...document.querySelectorAll('button')].find(
      (b) => (b.getAttribute('title') || '') === '浏览器'
    )
    if (!entry) return { error: '找不到「浏览器」入口按钮' }
    entry.click()
    await sleep(2500)
  }

  const input = [...document.querySelectorAll('input')].find((i) =>
    /网址|搜索/.test(i.getAttribute('placeholder') || '')
  )
  if (!input) return { error: '面板开了但找不到地址栏 input' }

  const wv = document.querySelector('webview, wishful-webview')
  if (!wv) return { error: '没有 webview 元素' }

  // 2) 装一次性监听：记录 did-start-loading / did-finish-load / did-fail-load
  const events = []
  const stamp = () => Math.round(performance.now())
  try {
    wv.addEventListener('did-start-loading', () => events.push({ e: 'start', t: stamp() }))
    wv.addEventListener('did-finish-load', () => events.push({ e: 'finish', t: stamp() }))
    wv.addEventListener('did-fail-load', (ev) =>
      events.push({ e: 'fail', t: stamp(), code: ev.errorCode, desc: ev.errorDescription })
    )
  } catch (err) {
    events.push({ e: 'listen-error', msg: String(err) })
  }

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  const t0 = stamp()
  setter.call(input, 'http://localhost:5273/')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(100)
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
  )

  // 3) 分档观察：每档只看「现在能不能拿到图、拿到的是哪一帧」
  const shots = []
  for (const waitMs of [500, 2000, 8000, 20000]) {
    const elapsed = stamp() - t0
    if (elapsed < waitMs) await sleep(waitMs - elapsed)
    let liveUrl = ''
    let err = ''
    try {
      liveUrl = String(wv.getURL())
    } catch (e) {
      err = String(e)
    }
    const s0 = stamp()
    const dataUrl = await Promise.race([
      wv.capturePage().then((img) => img.toDataURL()),
      new Promise((res) => setTimeout(() => res('__timeout'), 12000))
    ])
    shots.push({
      atMs: stamp() - t0,
      liveUrl,
      urlErr: err,
      shotMs: stamp() - s0,
      len: dataUrl === '__timeout' ? 0 : dataUrl.length,
      hash: dataUrl === '__timeout' ? '__timeout' : fnv(dataUrl)
    })
  }

  return { target: 'http://localhost:5273/', totalMs: stamp() - t0, events, shots }
})()
