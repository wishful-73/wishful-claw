// T-410 §10.3 的可重放版：证明「加载中/加载失败的截图不报错，但给的是上一帧」。
//
// 现象：内置浏览器从 A 页导航到 B 页（B 一直连不上、或直接 DNS 失败），
// 等多久都拿到了 A 的图，`getURL()` 却已经是 B —— 对 agent 来说这比报错更坏，
// 它会把上一张成功的图当成本次结果去判断。
//
// 为什么是页面内脚本而不是独立 node 脚本：`<webview>` 的 `capturePage()` 只在渲染层
// 上下文里存在（shim 把它翻译成 `pane:capture`），脱离页面无从调用。
// 所以这里交给 cdp-eval 去注入：
//
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/pane-shot-stale-frame.js
//
// 前置：dev 壳起来（CDP 9334），内置浏览器面板已打开过一次（地址栏存在即可）。
// 判据：三次截图的 `hash` 相同 ⇒ 旧帧被静默返回；`liveUrl` 变化证明导航真的发生了。
// 注意 cdp-eval 即使成功也可能 exitCode 1（libuv 断言），看 stdout 的 JSON，不看退出码。

;(async () => {
  const fnv = (s) => {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i += 97) {
      h ^= s.charCodeAt(i)
      h = (h * 0x01000193) >>> 0
    }
    return h.toString(16)
  }
  const input = [...document.querySelectorAll('input')].find((i) =>
    /网址|搜索/.test(i.getAttribute('placeholder') || '')
  )
  if (!input) return { error: '找不到地址栏 input（内置浏览器面板没开？）' }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set

  const go = async (url, waitMs) => {
    setter.call(input, url)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 100))
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
    )
    await new Promise((r) => setTimeout(r, waitMs))
    const wv = document.querySelector('webview, wishful-webview')
    if (!wv) return { want: url, error: '没有 webview' }
    let liveUrl = ''
    try {
      liveUrl = String(wv.getURL())
    } catch {}
    const t0 = performance.now()
    const dataUrl = await Promise.race([
      wv.capturePage().then((img) => img.toDataURL()),
      new Promise((res) => setTimeout(() => res('__timeout'), 12000))
    ])
    return {
      want: url,
      liveUrl,
      waitMs,
      shotMs: Math.round(performance.now() - t0),
      len: dataUrl === '__timeout' ? 0 : dataUrl.length,
      hash: dataUrl === '__timeout' ? '__timeout' : fnv(dataUrl)
    }
  }

  const out = []
  out.push(await go('https://example.com/', 3500))
  // 不可路由地址：TCP 一直挂到超时，页面停在 loading
  out.push(await go('http://10.255.255.1:8123/', 800))
  out.push(await go('http://10.255.255.1:8123/', 6000))
  return out
})()
