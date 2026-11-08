/**
 * 渠道特定工具分发探针（T-160）。
 *
 * 证明什么
 * --------
 * 14 条 `plugin:feishu:*` / `plugin:weixin:*` 在 sidecar 的方法表里**已经注册**，
 * 且分发到了 `executeChannelSpecificPluginTool`（而不是掉进 `Unsupported method`）。
 *
 * 为什么不能只靠看代码
 * --------------------
 * 注册环节有两个静默失败点，都不会报错、只会「工具莫名不可用」：
 *
 * 1. **键名格式**：方法表用斜杠（`plugin/feishu/send-image`），
 *    而 IPC 通道名用冒号。写错一个符号就是另一条方法，表里查不到。
 * 2. **`const` 的 TDZ**：`runtimeHandlers` 是 `const`，注册语句必须排在它
 *    之后。排在前面会在模块加载时抛 `Cannot access before initialization`，
 *    整个 sidecar 起不来 —— 但如果注册被包在 try 里就变成静默失效。
 *
 * 所以这里直接照壳的帧协议问 sidecar 要答案。
 *
 * 判据
 * ----
 * **不看返回值内容**，只看两件事：
 *
 * - 回的是 `invoke-result` 而不是 `Unsupported method` ⇒ 方法表里有它
 * - 返回体里带 `error` 且文案是业务失败（渠道未启动 / 缺参数） ⇒
 *   确实走进了 `executeFeishuChannelTool` 的分发
 *
 * 没配真实渠道时这 14 条**必然业务失败**，那是对的 —— 探针要的是「路通了」。
 *
 * 用法
 * ----
 *   node scripts/probes/sidecar-channel-tools.mjs              默认 src/sidecar/dist/runtime.mjs
 *   node scripts/probes/sidecar-channel-tools.mjs <runtime.mjs>
 *
 * 退出码：0 全过，1 有失败项。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { decode, encode } from '@msgpack/msgpack'

const FRAME_HEADER_BYTES = 4
const TIMEOUT_MS = 30_000

const entry = resolve(
  process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'src/sidecar/dist/runtime.mjs'
)

let failures = 0
function check(name, ok, detail) {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

if (!existsSync(entry)) {
  console.error(`找不到 sidecar 入口：${entry}\n先跑 node scripts/build-sidecar.mjs`)
  process.exit(1)
}

/** 14 条：冒号形态（IPC 通道名）→ 斜杠形态（sidecar 方法名）。 */
const CHANNEL_TOOLS = [
  'plugin:feishu:send-image',
  'plugin:feishu:send-file',
  'plugin:feishu:send-mention',
  'plugin:feishu:send-urgent',
  'plugin:feishu:list-members',
  'plugin:feishu:bitable:list-apps',
  'plugin:feishu:bitable:list-tables',
  'plugin:feishu:bitable:list-fields',
  'plugin:feishu:bitable:get-records',
  'plugin:feishu:bitable:create-records',
  'plugin:feishu:bitable:update-records',
  'plugin:feishu:bitable:delete-records',
  'plugin:weixin:send-image',
  'plugin:weixin:send-file'
]

// 隔离数据目录：探针不该读也不该写任何真实库
const dataDir = mkdtempSync(join(tmpdir(), 'sidecar-chanprobe-'))

const child = spawn(process.execPath, [entry], {
  env: {
    ...process.env,
    WISHFULCLAW_DATA_DIR: dataDir,
    WISHFULCLAW_INSTANCE_KIND: 'dev'
  },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true
})

let stderrText = ''
child.stderr.on('data', (chunk) => {
  stderrText += chunk.toString('utf8')
})

const pendingFrames = []
const waiters = []
let inbox = Buffer.alloc(0)

child.stdout.on('data', (chunk) => {
  inbox = Buffer.concat([inbox, chunk])
  while (inbox.length >= FRAME_HEADER_BYTES) {
    const len = inbox.readUInt32BE(0)
    if (inbox.length < FRAME_HEADER_BYTES + len) break
    const body = inbox.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + len)
    inbox = inbox.subarray(FRAME_HEADER_BYTES + len)
    let message
    try {
      message = decode(body)
    } catch {
      continue
    }
    const waiter = waiters.shift()
    if (waiter) waiter(message)
    else pendingFrames.push(message)
  }
})

function nextFrame(timeoutMs = TIMEOUT_MS) {
  if (pendingFrames.length > 0) return Promise.resolve(pendingFrames.shift())
  return new Promise((resolveFrame, rejectFrame) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(onFrame)
      if (index >= 0) waiters.splice(index, 1)
      rejectFrame(new Error(`等帧超过 ${timeoutMs}ms`))
    }, timeoutMs)
    function onFrame(message) {
      clearTimeout(timer)
      resolveFrame(message)
    }
    waiters.push(onFrame)
  })
}

function writeFrame(payload) {
  const body = encode(payload)
  const header = Buffer.alloc(FRAME_HEADER_BYTES)
  header.writeUInt32BE(body.length, 0)
  child.stdin.write(Buffer.concat([header, body]))
}

let invokeSeq = 1
async function invoke(method, params = {}) {
  const id = invokeSeq++
  writeFrame({ kind: 'invoke', id, method, params })
  for (;;) {
    const message = await nextFrame()
    if (message?.kind === 'event') continue
    // sidecar 反过来要 worker 数据。探针没有 worker，如实回失败帧。
    if (message?.kind === 'call') {
      writeFrame({
        kind: 'call-result',
        id: message.id,
        ok: false,
        error: '探针没有 worker（预期行为）'
      })
      continue
    }
    if (message?.kind !== 'invoke-result' || message.id !== id) {
      throw new Error(`回包不是本次 invoke：kind=${message?.kind} id=${message?.id}`)
    }
    if (!message.ok) return { __frameError: String(message.error ?? '') }
    return message.result
  }
}

const cleanup = () => {
  try {
    child.kill()
  } catch {}
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {}
}

try {
  writeFrame({ kind: 'hello', token: 'probe' })
  const ready = await nextFrame(15_000)
  check('握手 ready', ready?.kind === 'ready', `pid=${ready?.pid}`)

  // 先确认对照点：不存在的方法必须回 Unsupported，
  // 否则下面「不是 Unsupported 就算过」的判据就失去意义。
  const control = await invoke('plugin/feishu/__definitely-not-a-method')
  const controlBlocked =
    control?.__frameError !== undefined || /Unsupported|Unknown/i.test(JSON.stringify(control))
  check(
    '对照：不存在的方法被拒',
    controlBlocked,
    JSON.stringify(control)?.slice(0, 100)
  )

  for (const channel of CHANNEL_TOOLS) {
    const method = channel.replace(/:/g, '/')
    const result = await invoke(method, {})
    const text = JSON.stringify(result) ?? ''
    // 「路通了」的判据：不是帧级 Unsupported，且拿到了业务层的回话
    // （失败也行 —— 没配渠道本来就该失败）。
    const routed = !/Unsupported method/i.test(text) && result?.__frameError === undefined
    check(`${method} 已分发`, routed, routed ? text.slice(0, 80) : text.slice(0, 160))
  }
} catch (error) {
  check('探针流程', false, error?.message ?? String(error))
} finally {
  cleanup()
}

if (stderrText.trim()) {
  const lines = stderrText.trim().split('\n')
  console.log('\n── sidecar stderr（末 10 行）──')
  console.log(lines.slice(-10).join('\n'))
}

console.log(
  failures === 0
    ? '\n全部通过：14 条渠道工具已在 sidecar 方法表里分发。'
    : `\n${failures} 项失败。`
)
process.exit(failures === 0 ? 0 : 1)
