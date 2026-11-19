// T-417 验证：设备面板改成工具栏第二行后，第二行是否落在 pane 矩形之外。
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/t417-device-bar.js --timeout 40000
//
// 判据：第二行矩形 ∩ pane 矩形 = ∅（T-417 判据 3）。
//
// 为什么量「pane 容器」而不是 pane 本身：浏览器主体是壳建的原生 WebView2 子窗口（T-402 的 `wv-*`），
// 原生窗口的 bounds 由壳按 `<webview>` 元素的父容器算，DOM 里量容器就等于量它。
//
// 注意：本脚本会点开右侧浏览器面板并展开设备行，跑完不会收起（下次进来仍是展开态）。
;(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      left: Math.round(r.left),
      right: Math.round(r.right),
      h: Math.round(r.height),
      w: Math.round(r.width)
    }
  }

  // 1) 打开右侧浏览器面板
  if (!document.querySelector('webview, wishful-webview')) {
    const entry = [...document.querySelectorAll('button')].find(
      (b) => (b.getAttribute('title') || '') === '浏览器'
    )
    if (!entry) return { error: '找不到「浏览器」入口按钮' }
    entry.click()
    await sleep(2500)
  }
  const wv = document.querySelector('webview, wishful-webview')
  if (!wv) return { error: 'webview 元素不存在（面板没开？）' }
  const pane = wv.parentElement
  const paneBefore = rect(pane)

  // 2) 展开设备行（已经是展开态就跳过）
  const trigger = [...document.querySelectorAll('button')].find((b) =>
    /设备|device/i.test(`${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''}`)
  )
  if (!trigger) return { error: '找不到设备模式按钮' }
  if (trigger.getAttribute('aria-expanded') !== 'true') {
    trigger.click()
    await sleep(400)
  }

  // 3) 工具栏的每一行
  const toolbar = trigger.parentElement?.parentElement
  const rows = toolbar
    ? [...toolbar.children].map((el, i) => ({
        i,
        rect: rect(el),
        text: (el.textContent || '').trim().slice(0, 32)
      }))
    : []
  const line2 = rows[1] || null
  const paneAfter = rect(pane)
  const overlap = line2 ? Math.max(0, Math.min(line2.rect.bottom, paneAfter.bottom) - Math.max(line2.rect.top, paneAfter.top)) : null

  return {
    expanded: trigger.getAttribute('aria-expanded'),
    toolbar: rect(toolbar),
    rows,
    pane: paneAfter,
    paneMovedDownBy: paneAfter.top - paneBefore.top,
    overlapHeightWithPane: overlap,
    verdict: overlap === 0 ? 'ok 第二行与 pane 不相交' : `第二行与 pane 重叠 ${overlap}px`
  }
})()
