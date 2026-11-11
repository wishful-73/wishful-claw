#!/usr/bin/env node
// 验证 T-247 的崩溃观测（`src/tauri/src/webview_watch.rs`）真的会落日志。
//
// ⚠️ **破坏性**：`Page.crash` 会让主窗口的 renderer 当场崩掉，dev 壳大概率白屏，
//    跑完一般要重启壳。这是验证「崩溃时日志有没有东西」唯一可靠的办法 ——
//    光看「启动时没报装不上」证明不了回调真的挂上了（`add_ProcessFailed`
//    返回 Ok 也可能因为接口代次不对而永远不回调）。
//
// 判据：日志里出现 `[crash] [webview2] 进程失败 kind=` 就算通。
//
// 用法：
//   node scripts/probes/webview-crash-detect.mjs
//   node scripts/probes/webview-crash-detect.mjs --port 9334 --log "C:\...\2026-11-11.log"
//
// 退出码：0 = 抓到日志；2 = 没抓到（监听没生效）；3 = 环境问题（CDP 不通 / 日志不存在）

import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const port = Number(argOf('port', '9334'))
const today = new Date().toISOString().slice(0, 10)
const logPath = argOf('log', join(homedir(), '.wishful-work-dev', 'logs', `${today}.log`))

if (!existsSync(logPath)) {
  console.error(`[crash-probe] 日志不存在: ${logPath}`)
  console.error('            确认壳起过、且数据目录是 dev 的（.wishful-work-dev）')
  process.exit(3)
}

const readLog = () => readFileSync(logPath, 'utf8')
const before = readLog()
const beforeCrashLines = (before.match(/\[crash\]/g) || []).length

let targets
try {
  targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
} catch (e) {
  console.error(`[crash-probe] CDP ${port} 连不上: ${e.message}`)
  console.error('            壳起了吗？dev 壳的调试端口是 9334。')
  process.exit(3)
}

// 主窗口的特征：url 指向上面的 dev server（5273）。内置浏览器面板是外部站点，别选错。
const page =
  targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1')) ||
  targets.find((t) => t.type === 'page')

if (!page) {
  console.error('[crash-probe] CDP 上没有 page 目标')
  process.exit(3)
}

console.log(`[crash-probe] 目标: ${page.url}`)
console.log(`[crash-probe] 日志: ${logPath}`)
console.log(`[crash-probe] 崩溃前 [crash] 行数: ${beforeCrashLines}`)
console.log('[crash-probe] 发 Page.crash …… 主窗口会白掉，这是预期行为')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP websocket 连不上')), { once: true })
})

let seq = 0
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    const onMsg = (e) => {
      let msg
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      if (msg.id === id) {
        ws.removeEventListener('message', onMsg)
        res(msg)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method, params }))
    // renderer 崩了也拿不到回执，5 秒后自己收摊。
    setTimeout(() => res({ timeout: true }), 5000)
  })

await send('Page.enable')
await send('Page.crash')

// WebView2 检测进程死亡 + 投递 ProcessFailed 有个几百毫秒到几秒的延迟。
await new Promise((r) => setTimeout(r, 8000))

const after = readLog()
const hits = after.split('\n').filter((line) => line.includes('[crash]'))

console.log('')
if (hits.length > beforeCrashLines) {
  console.log(`[crash-probe] ✅ 抓到 ${hits.length - beforeCrashLines} 条崩溃日志：`)
  for (const line of hits.slice(beforeCrashLines)) console.log(`  ${line.trim()}`)
  console.log('')
  console.log('[crash-probe] T-247 的观测链路通了。壳已白屏，请重启 dev 壳。')
  process.exit(0)
}

console.error(`[crash-probe] ❌ 没抓到崩溃日志（当前 [crash] 行数仍是 ${beforeCrashLines}）`)
console.error('            可能是：① webview_watch 没挂上；② 接口代次不对，回调永远不来；')
console.error('            ③ Page.crash 只崩了 renderer 而 WebView2 没把它当 ProcessFailed。')
process.exit(2)
