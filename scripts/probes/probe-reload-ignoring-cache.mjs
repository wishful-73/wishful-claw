// T-578 真机判据：内置浏览器「刷新 / 前往（同址）/ 重试」是否真的重载。
//
// 判的是**壳侧那条通道是否把页面真的重载了**，不是「方法存不存在」——
// 方法存在但没发通道（或发的通道壳侧没实现）时，下面 startDelta 会是 0，判红。
//
// 用法（dev 壳必须开着，CDP 端口默认 9334）：
//   node scripts/probe-reload-ignoring-cache.mjs
//   node scripts/probe-reload-ignoring-cache.mjs --port 9334 --url http://127.0.0.1:5273/
//   node scripts/probe-reload-ignoring-cache.mjs --counterproof   # 反证：把方法掏空，必须判红
//
// 退出码：0 = PASS；1 = FAIL（含反证不成立）。
//
// ## 为什么不用 data: 文档
//
// `ignoreCache` 是 HTTP 缓存语义，`data:` 没有缓存层，测了等于没测。
// 默认拿 dev 前端服务自己当靶子，它一定在、且一定会回 200。
//
// ## 为什么必须先反证
//
// 记忆 #64：断言写完要能失败。`--counterproof` 会把 `reloadIgnoringCache`
// 换成不发通道的空实现；它要是也报 PASS，说明这条判据测的不是重载。

import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = argOf('--port', '9334')
const targetUrl = argOf('--url', 'http://127.0.0.1:5273/')
const counterproof = argv.includes('--counterproof')

/** 探针主体：跑在渲染进程里，返回一段 JSON 字符串。 */
function buildScript({ url, disableReload }) {
  return `(async () => {
  const C = customElements.get('wishful-webview')
  if (!C) return JSON.stringify({ fatal: 'NO_TAG：渲染进程里没有 wishful-webview' })

  const el = document.createElement('wishful-webview')
  el.id = 't578-probe'
  el.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:200px;'
  document.body.appendChild(el)

  const seen = { start: 0, finish: 0, stop: 0, fail: 0, lastFail: null }
  el.addEventListener('did-start-loading', () => (seen.start += 1))
  el.addEventListener('did-finish-load', () => (seen.finish += 1))
  el.addEventListener('did-stop-loading', () => (seen.stop += 1))
  el.addEventListener('did-fail-load', (e) => {
    seen.fail += 1
    seen.lastFail = e && e.payload ? e.payload : null
  })

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  el.src = ${JSON.stringify(url)}
  await sleep(4000)
  const before = { ...seen }

  let threw = null
  let logged = null
  const origErr = console.error
  console.error = (...a) => { logged = a.map(String).join(' '); origErr.apply(console, a) }
  try {
    ${disableReload ? "el.reloadIgnoringCache = () => Promise.resolve()" : 'el.reloadIgnoringCache()'}
  } catch (e) {
    threw = String(e && e.message ? e.message : e)
  }
  await sleep(4000)
  console.error = origErr

  const after = { ...seen }
  const startDelta = after.start - before.start
  el.remove()

  return JSON.stringify({ paneId: el.__paneId, before, after, startDelta, threw, logged })
})()`
}

const dir = mkdtempSync(join(tmpdir(), 't578-probe-'))
const scriptFile = join(dir, 'probe.js')
writeFileSync(scriptFile, buildScript({ url: targetUrl, disableReload: counterproof }), 'utf8')

// 本文件与 cdp-eval.mjs 同在 scripts/probes/ 下。
const cdpEval = join(import.meta.dirname, 'cdp-eval.mjs')
const run = spawnSync(
  process.execPath,
  [cdpEval, '--port', port, '--file', scriptFile, '--timeout', '30000'],
  { encoding: 'utf8' }
)
rmSync(dir, { recursive: true, force: true })

const raw = (run.stdout ?? '').trim()
if (run.status !== 0 || !raw) {
  console.error(`[T-578] 探针没跑通（exit=${run.status}）`)
  console.error(raw || (run.stderr ?? '').trim())
  process.exit(1)
}

let result
try {
  result = JSON.parse(raw)
} catch {
  console.error('[T-578] 探针输出不是 JSON：', raw)
  process.exit(1)
}

if (result.fatal) {
  console.error(`[T-578] ${result.fatal}`)
  process.exit(1)
}

const clean = result.threw === null && result.logged === null

if (counterproof) {
  const red = result.startDelta === 0
  console.log(
    `[T-578] 反证：把 reloadIgnoringCache 掏空后 startDelta=${result.startDelta} → ` +
      (red ? '按预期判红（判据是真的）' : '**判据是假的**（掏空了还在涨）')
  )
  process.exit(red ? 0 : 1)
}

const pass = result.startDelta > 0 && clean
console.log(
  `[T-578] start ${result.before.start}→${result.after.start}（Δ${result.startDelta}）` +
    ` finish ${result.before.finish}→${result.after.finish}` +
    `｜抛出=${result.threw ?? '无'}｜shim 报错=${result.logged ?? '无'}`
)
console.log(`[T-578] ${pass ? 'PASS：刷新真的重载了页面' : 'FAIL：页面没有重载'}`)
process.exit(pass ? 0 : 1)
