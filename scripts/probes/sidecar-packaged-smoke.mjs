/**
 * 打包版 sidecar 冒烟（T-157）。
 *
 * 为什么需要它
 * ------------
 * 装机版渠道能不能用，取决于两件事同时成立，而这两件事在 `cargo test` 里都测不到：
 *
 *   1. `sidecar/runtime.mjs` 被 `bundle.resources` 带进了 exe 旁边
 *   2. 有可用的 node 解释器 —— **bundle 只能用 `node:` 内置模块，
 *      没有 node 解释器就是一堆死文本**
 *
 * 只用系统 PATH 里的 node 去测是测不出运行时那一层的：那证明的是「开发机有 node」，
 * 不是「装到别人电脑上能跑」。所以解释器按壳的同一条顺序找：
 * `WISHFUL_CLAW_NODE` → 安装目录 `sidecar/node.exe`（T-526 之前的老布局）→ 系统 `node`。
 * T-526 之后安装包里**不再背** node.exe（改为用到才下载到数据目录），
 * 所以「包里没有 node.exe」不再算失败，只提示。
 *
 * 它做的事
 * --------
 * 直接照壳的帧协议（`src/sidecar/main.mjs` 模块头）对话，不经过壳：
 *
 *   我 → node.exe runtime.mjs     { kind: "hello", token }
 *   node.exe → 我                 { kind: "ready", pid }
 *   我 → { kind: "invoke", id, method, params }
 *   node.exe → 我                 { kind: "invoke-result", id, ok, result | error }
 *
 * 调三个方法，覆盖三层能力：
 *
 * | 方法 | 证明什么 |
 * |---|---|
 * | `sidecar/ping` | 帧协议、握手、握手后的 invoke 通路 |
 * | `plugin/status` | 渠道运行时（`ChannelManager`）确实构建起来了 |
 * | `plugin/feishu/install-start` | 真业务：能出网、能拿二维码（T-156） |
 *
 * 用法
 * ----
 *   node scripts/probes/sidecar-packaged-smoke.mjs                    默认找项目根 `release/`
 *   node scripts/probes/sidecar-packaged-smoke.mjs <exe目录>
 *   node scripts/probes/sidecar-packaged-smoke.mjs <exe目录> --offline  跳过飞书那步（不出网）
 *
 * 退出码：0 全过，1 有失败项。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { decode, encode } from '@msgpack/msgpack'

const FRAME_HEADER_BYTES = 4
const TIMEOUT_MS = 45_000

const args = process.argv.slice(2)
const offline = args.includes('--offline')
const exeDir = resolve(args.find((a) => !a.startsWith('--')) ?? 'release')

let failures = 0
function check(name, ok, detail) {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

// ── 先确认包里的东西齐 ────────────────────────────────────────────────

const entry = join(exeDir, 'sidecar', 'runtime.mjs')
const packagedNode = join(exeDir, 'sidecar', 'node.exe')

// T-526：解释器按壳的顺序找，包里没有就往下落，不再当硬前置。
// 数据目录那份 runtime 由按需下载落地，探针不替它猜路径（需要时用 WISHFUL_CLAW_NODE 指定）。
//
// T-564：这里的兜底与产品 `resolve_node_with_source()` **同一条顺位**（字面量 `node`
// 走 OS 的 PATH），所以它不是「替产品兜」，而是「赛真实的现场」。代价是探针绿了
// 并不能证明产品自己能找到解释器 —— 下面会把命中的是第几顺位单独打出来，
// 对账时直接与壳日志里 `node 来源：` 那一行比。
const nodeExe =
  process.env.WISHFUL_CLAW_NODE?.trim() || (existsSync(packagedNode) ? packagedNode : 'node')

const nodePosition = process.env.WISHFUL_CLAW_NODE?.trim()
  ? '1. WISHFUL_CLAW_NODE 显式指定'
  : existsSync(packagedNode)
    ? '3. 安装目录 sidecar'
    : '4. 系统 PATH（自动兜底，来源不可控）'

for (const [label, path] of [
  ['sidecar/runtime.mjs', entry],
  // T-545：runtime.mjs 运行时用 `new URL('./dsh-loader.mjs', import.meta.url)` 起 ESM
  // resolve hook。它必须是**同一个目录里的独立文件** —— 漏了的话 `extension-js/list-tools`
  // 直接 `Cannot find module`，所有 dsh 插件服务端半全灭，而 hello 握手仍然成功。
  // 在此之前这个探针只看 runtime.mjs，于是 2.0.11 带着这个洞出了包。
  ['sidecar/dsh-loader.mjs', join(exeDir, 'sidecar', 'dsh-loader.mjs')],
  ['worker/wishful-work-worker.exe', join(exeDir, 'worker', 'wishful-work-worker.exe')]
]) {
  check(`${label} 存在`, existsSync(path), path)
}
if (failures > 0) {
  console.error('\n包里缺文件 —— 打包链路有问题，后面不用测了。')
  process.exit(1)
}

// 解释器是「有就行」，不是「包里必须有」：T-526 改成按需下载后安装包刻意不带它。
check(
  'node 解释器可用',
  nodeExe === 'node' ? true : existsSync(nodeExe),
  `${nodePosition}${nodeExe === 'node' ? '' : ` ${nodeExe}`}`
)

// ── 起 sidecar（用包里那个 node.exe，不是系统 node）───────────────────

// 隔离数据目录：探针不该读也不该写任何真实库
const dataDir = mkdtempSync(join(tmpdir(), 'sidecar-smoke-'))

const child = spawn(nodeExe, [entry], {
  cwd: exeDir,
  env: {
    ...process.env,
    WISHFULCLAW_DATA_DIR: dataDir,
    WISHFULCLAW_INSTANCE_KIND: 'dev',
    // 探针不是 Tauri 壳，不需要它去推事件
    ELECTRON_RUN_AS_NODE: '1'
  },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true
})

let stderrText = ''
child.stderr.on('data', (chunk) => {
  stderrText += chunk.toString('utf8')
})

/** 收帧：4 字节大端长度 + msgpack body。 */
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
    } catch (error) {
      console.log(`FAIL  解帧失败: ${error?.message ?? error}`)
      failures++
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
async function invoke(method, params = null) {
  const id = invokeSeq++
  writeFrame({ kind: 'invoke', id, method, params })
  for (;;) {
    const message = await nextFrame()
    // 业务自己推的 event 帧会插队，跳过
    if (message?.kind === 'event') continue
    // sidecar 反过来请壳转发 worker 请求。探针没有 worker，
    // 必须如实回一个失败帧 —— 不理它的话 sidecar 会一直等到自己的超时。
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
    if (!message.ok) return { __error: String(message.error ?? '') }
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
  // ── 握手 ──
  writeFrame({ kind: 'hello', token: 'probe' })
  const ready = await nextFrame(15_000)
  check(
    '握手 ready',
    ready?.kind === 'ready' && typeof ready.pid === 'number',
    `pid=${ready?.pid}`
  )

  // ── 帧协议 ──
  const ping = await invoke('sidecar/ping')
  check('sidecar/ping 有回应', ping !== undefined, JSON.stringify(ping)?.slice(0, 80))

  // ── 渠道运行时构建起来了（ChannelManager 活着才有意义）──
  // 用 `sidecar/status` 而不是 `sidecar/channels`：后者要读渠道配置，必须经 worker 转发，
  // 而探针没有 worker。status 是纯运行时自述，不碰 worker。
  const status = await invoke('sidecar/status')
  check(
    'sidecar/status 有自述',
    status !== undefined && status.__error === undefined,
    JSON.stringify(status)?.slice(0, 120)
  )

  // ── 真业务：能出网、能出二维码（T-156）──
  if (offline) {
    console.log('SKIP  飞书 install-start（--offline）')
  } else {
    const started = await invoke('plugin/feishu/install-start', { domain: 'feishu' })
    const ok = started?.ok === true && typeof started?.qrUrl === 'string' && !!started?.installId
    check(
      'plugin/feishu/install-start 拿到二维码',
      ok,
      ok ? `installId=${started.installId}` : JSON.stringify(started)?.slice(0, 200)
    )
  }
} catch (error) {
  check('探针流程', false, error?.message ?? String(error))
} finally {
  cleanup()
}

if (stderrText.trim()) {
  console.log('\n── sidecar stderr ──')
  console.log(stderrText.trim().split('\n').slice(-15).join('\n'))
}

console.log(
  failures === 0
    ? '\n全部通过：打包产物里的 sidecar 可以独立跑起来。'
    : `\n${failures} 项失败。`
)
process.exit(failures === 0 ? 0 : 1)
