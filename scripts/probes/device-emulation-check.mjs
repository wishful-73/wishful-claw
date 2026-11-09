// 内置浏览器设备仿真探针（T-207）。
//
// 用法: node scripts/probes/device-emulation-check.mjs [port]
//       port 缺省 9334（dev 壳的 remote-debugging 端口）
//
// 验什么：`browser:set-device` 各模式下去读 guest 的 `window.innerWidth/Height`
// 是否等于预设值。命令链是 shim 的 `webview` 元素 → `browser:set-device`
// → 壳调 CDP `Emulation.setDeviceMetricsOverride`。
//
// ## 为什么必须注入 viewport meta
//
// 页面没有 `<meta name="viewport">` 时，移动端模拟的 layout viewport 宽恒为
// **980**，高度按 `980/width` 等比缩放。拿 `about:blank` 量会看到
// 「320×2560 报成 980×7840」，很容易误判成「DPI 二次放大」——T-207 就踩过。
// 真实站点都有 viewport meta，探针也必须先注进去再量。
//
// 退出码：0 全过 / 1 有失败 / 2 参数错 / 3 连不上壳

const port = Number(process.argv[2] ?? 9334)

const expr = `(async () => {
  const wv = document.createElement('webview')
  wv.style.cssText = 'position:fixed;left:20px;top:20px;width:1000px;height:700px;z-index:2147483000;display:block'
  wv.setAttribute('src', 'about:blank')
  document.body.appendChild(wv)
  await new Promise(r => setTimeout(r, 2000))
  const wcid = wv.getWebContentsId()

  // 每次 set-device 后都会重建 layout viewport，meta 必须重注
  const inject = () => wv.executeJavaScript(
    'document.head.innerHTML = \\'<meta name="viewport" content="width=device-width,initial-scale=1">\\'; 1'
  )
  const read = () => wv.executeJavaScript(
    'JSON.stringify([window.innerWidth, window.innerHeight, window.devicePixelRatio])'
  )

  await inject()
  const out = []
  const cases = [
    ['iphone', null, [390, 844, 3]],
    ['pixel', null, [412, 915, 2.625]],
    ['ipad', null, [820, 1180, 2]],
    // 高度 3000 超过 CUSTOM_VIEWPORT_MAX=2560，应该被夹取
    ['custom', { width: 320, height: 3000 }, [320, 2560, 3]],
    ['custom', { width: 390, height: 844 }, [390, 844, 3]],
  ]

  for (const [mode, custom, want] of cases) {
    const res = await window.electron.ipcRenderer.invoke('browser:set-device', { webContentsId: wcid, mode, custom })
    await new Promise(r => setTimeout(r, 400))
    await inject()
    await new Promise(r => setTimeout(r, 200))
    const got = JSON.parse(await read())
    out.push({
      label: custom ? mode + ' ' + custom.width + 'x' + custom.height : mode,
      success: res?.success === true,
      got,
      want,
      ok: res?.success === true && got[0] === want[0] && got[1] === want[1] && Math.abs(got[2] - want[2]) < 0.001,
    })
  }

  // pc = 取消仿真，回到容器尺寸
  await window.electron.ipcRenderer.invoke('browser:set-device', { webContentsId: wcid, mode: 'pc' })
  await new Promise(r => setTimeout(r, 400))
  const restored = JSON.parse(await read())
  out.push({
    label: 'pc（取消仿真）',
    success: true,
    got: restored,
    want: [1000, 700],
    ok: restored[0] === 1000 && restored[1] === 700,
  })

  wv.remove()
  return JSON.stringify(out)
})()`

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json().catch(() => null)
if (!targets) {
  console.error(`连不上 CDP :${port}（壳没起？端口被别的实例占了？）`)
  process.exit(3)
}

const { spawn } = await import('node:child_process')
const child = spawn(
  process.execPath,
  ['scripts/probes/cdp-eval.mjs', '--port', String(port), '--timeout', '90000', '--expr', expr],
  { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'inherit'] }
)

let buf = ''
child.stdout.on('data', (c) => (buf += c.toString()))

child.on('exit', (code) => {
  if (code !== 0) {
    console.error(buf.trim())
    process.exit(code ?? 1)
  }

  let rows
  try {
    rows = JSON.parse(buf.trim())
  } catch {
    console.error('返回不是 JSON：')
    console.error(buf.trim())
    process.exit(1)
  }

  let failed = 0
  for (const r of rows) {
    const mark = r.ok ? '✅' : '❌'
    const got = Array.isArray(r.got) ? r.got.join('×') : JSON.stringify(r.got)
    const want = r.want.join('×')
    const detail = r.ok ? got : `拿到 ${got}，应为 ${want}${r.success ? '' : '（通道返回失败）'}`
    console.log(`${mark} ${r.label.padEnd(18)} ${detail}`)
    if (!r.ok) failed += 1
  }

  console.log(failed === 0 ? `\n${rows.length}/${rows.length} 全过` : `\n${rows.length - failed}/${rows.length} 通过，${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
})
