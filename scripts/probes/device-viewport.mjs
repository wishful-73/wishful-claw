/**
 * dev 回执「SetDevice(iphone) 这轮回 390x844，上一轮记 980x2121」的量化探针。
 *
 * ## 为什么两个数字可能都对
 *
 * | 数字 | 来源 | 含义 |
 * |---|---|---|
 * | 390×844 | 预设里的 `width/height`，直接回给调用方 | **设备 CSS 视口**（iPhone 14 逻辑尺寸） |
 * | 980×2121 | 页面 `window.innerWidth` / layout viewport | 页面**没有** `<meta name="viewport">` 时的移动端默认布局宽 |
 *
 * 980 是 Chrome / WebView2 在「移动仿真 + 无 viewport meta」下的默认 layout 宽，
 * 高度按 `980 / 390 × 844 ≈ 2121` 折算。真实站点都有 viewport meta，
 * 注进去之后 `innerWidth` 就会回到 390。
 *
 * 所以这个探针**两种页面都量**：
 *   - 无 meta 的页面（about:blank 同源）→ 期待 innerWidth ≈ 980
 *   - 带 meta 的页面                     → 期待 innerWidth = 390
 *
 * 若两种页面在 390 预设下都报 390，那上一轮那个 980 就是「旧包 + 无 meta」，
 * 是口径差异不是回归。
 *
 * 用法：node scripts/probes/device-viewport.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CDP = resolve(HERE, 'cdp-eval.mjs')

const server = createServer((req, res) => {
  const meta = req.url.includes('meta')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(
    '<!doctype html><html><head><meta charset="utf-8">' +
      (meta ? '<meta name="viewport" content="width=device-width,initial-scale=1">' : '') +
      '</head><body style="margin:0">viewport-probe</body></html>'
  )
})
const port = await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)))
const BASE = `http://127.0.0.1:${port}`

/** 在一个 pane 上依次：建窗 → 读基线 → SetDevice(iphone) → 读三个口径。 */
const scriptFor = (path) => `
(async () => {
  const el = document.createElement('wishful-webview')
  el.style.cssText = 'position:fixed;left:0;top:0;width:420px;height:640px;'
  document.body.appendChild(el)
  el.setAttribute('src', ${JSON.stringify(BASE + path)})
  await new Promise((r) => setTimeout(r, 3500))
  if (!el.__created) { el.remove(); return JSON.stringify({ error: 'pane 未建出来' }) }

  const read = () => el.executeJavaScript(\`JSON.stringify({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    visualWidth: Math.round(window.visualViewport ? window.visualViewport.width : -1),
    screenWidth: window.screen ? window.screen.width : -1,
    dpr: window.devicePixelRatio,
    metaViewport: !!document.querySelector('meta[name="viewport"]')
  })\`)

  const before = await read()
  const id = el.getWebContentsId()

  const applied = await window.api.invoke('browser:set-device', { webContentsId: id, mode: 'iphone' })
  await new Promise((r) => setTimeout(r, 800))
  const after = await read()

  // 复位，别把这个 pane 留在仿真态
  await window.api.invoke('browser:set-device', { webContentsId: id, mode: 'pc' })
  el.remove()
  await new Promise((r) => setTimeout(r, 300))

  return JSON.stringify({ paneId: el.__paneId, before: JSON.parse(before), applied, after: JSON.parse(after) })
})()
`

async function run(path) {
  const child = spawn(process.execPath, [CDP, '--timeout', '45000', '--expr', scriptFor(path)], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout.on('data', (c) => (out += c))
  let err = ''
  child.stderr.on('data', (c) => (err += c))
  await new Promise((ok) => child.on('close', ok))
  const text = out.trim()
  if (!text || text === 'TIMEOUT') return { error: text || 'TIMEOUT', stderr: err.slice(-200) }
  try {
    return JSON.parse(text)
  } catch {
    return { error: 'non-json: ' + text.slice(0, 200) }
  }
}

const noMeta = await run('/plain')
const withMeta = await run('/meta')
server.close()

const show = (label, r) => {
  if (r.error) {
    console.log(label, '→ 失败:', r.error)
    return null
  }
  console.log(`${label}  pane=${r.paneId}  meta=${r.after.metaViewport}`)
  console.log('  回执 viewport :', JSON.stringify(r.applied.viewport))
  console.log('  SetDevice 前  : inner=' + r.before.innerWidth + 'x' + r.before.innerHeight +
    '  visual=' + r.before.visualWidth + '  screen=' + r.before.screenWidth + '  dpr=' + r.before.dpr)
  console.log('  SetDevice 后  : inner=' + r.after.innerWidth + 'x' + r.after.innerHeight +
    '  visual=' + r.after.visualWidth + '  screen=' + r.after.screenWidth + '  dpr=' + r.after.dpr)
  return r
}

console.log('')
show('[无 viewport meta]', noMeta)
console.log('')
show('[有 viewport meta]', withMeta)
console.log('')

// 判据：回执必须是 390x844（设备 CSS 视口）；带 meta 的页面 innerWidth 必须也是 390。
// 无 meta 页面报 980 属正常（Chrome 移动仿真的默认 layout 宽），不算失败。
const c1 = noMeta.applied?.viewport?.width === 390 && noMeta.applied?.viewport?.height === 844
const c2 = withMeta.after && withMeta.after.innerWidth === 390
const c3 = noMeta.after && noMeta.after.innerWidth >= 980

console.log('判据 1 回执 viewport = 390x844      :', c1 ? 'PASS' : 'FAIL')
console.log('判据 2 带 meta 页面 innerWidth = 390 :', c2 ? 'PASS' : 'FAIL')
console.log('判据 3 无 meta 页面 innerWidth ≈ 980 :', c3 ? 'PASS（默认 layout 宽，正常）' : 'FAIL')
process.exit(c1 && c2 ? 0 : 1)
