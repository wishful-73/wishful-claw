// 运行时全覆盖探针：拿 channels.ts 里声明的每条通道，在真壳里各打一次。
//
// 为什么要自己写：旧的 ipc-runtime-gap.mjs 只扫 `src/runtime` 的 C# `Register()`，
// **完全不看 sidecar 方法表** ⇒ `ssh/*`(45) 与 `terminal/*`(9) 这些在
// `src/sidecar/runtime.mjs` 里实现的能力，全被判成「能力不存在」。
// 真正的判据只能是「打一次，看它回没回一个非『未知方法』的结果」。
//
// **2026-11-10：旧量具已删除**（T-228 修法 2 采用「废弃」而非「补 sidecar 表」）。
// 理由：它的判据是静态推断，本仓能力分布在 C# worker / sidecar / Rust 壳三处，
// 静态表永远补不全；而本探针真打一次，覆盖面天然包含三者。
// 留一个会持续产出假缺口的工具，比没有工具更坏。
//
// 三条硬要求（都是今天踩出来的）：
//   1. 消息按 id 分发，不能「每发一条就覆盖 onmessage」—— 并发下会串号、丢消息；
//   2. 单条必须带超时，否则 `shell:exec` 这类会真跑起来一直等，整个探针挂死；
//   3. JSON 自己写文件，不用 shell 的 `>`（PowerShell 会写成 UTF-16 BOM）。
//
// 用法：node scripts/probes/channels-runtime-probe.mjs 9334 [--json] [--out <path>]
//
// 产出给 `caller-report.mjs` 消费的快照（默认写 `.wishful-claw/notes/channels.json`，
// 属临时目录、不入库；要长期留就自己用 --out 指到别处）。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PORT = process.argv[2] ?? '9334'
const AS_JSON = process.argv.includes('--json')
const OUT_IDX = process.argv.indexOf('--out')
const OUT_PATH = OUT_IDX > -1 ? process.argv[OUT_IDX + 1] : '.wishful-claw/notes/channels.json'
const ROOT = process.cwd()
const PER_CALL_TIMEOUT = 4000
const CONCURRENCY = 6

/** 从 channels.ts 抽出 `KEY: 'channel'` 形式的全部声明。 */
function readChannels() {
  const src = readFileSync(join(ROOT, 'src/renderer/src/lib/ipc/channels.ts'), 'utf8')
  const out = []
  const re = /^\s{2}([A-Z][A-Z_0-9]*)\s*:\s*'([^']+)'/gm
  let m
  while ((m = re.exec(src)) !== null) out.push({ key: m[1], channel: m[2] })
  return out
}

const channels = readChannels()

/**
 * 事件通道表（壳 → 渲染层推送）。
 *
 * ## 为什么必须单独拎出来（T-228 漏洞 B）
 *
 * `messagepack-channel-routing.ts` 有三张表，语义完全不同：
 *
 * | 表 | 条数 | 方向 |
 * |---|---:|---|
 * | `MESSAGEPACK_INVOKE_CHANNELS` | 351 | 渲染层 → 壳（请求） |
 * | `MESSAGEPACK_SEND_CHANNELS` | 7 | 渲染层 → 壳（单向） |
 * | `MESSAGEPACK_EVENT_CHANNELS` | 55 | 壳 → 渲染层（**推送**） |
 *
 * 事件通道**没有 invoke 落点**，是壳主动 emit 给渲染层的。拿 `window.api.invoke`
 * 去打必然报「未实现」—— 那是判据方向错，不是功能缺。
 *
 * 修之前 55 条里有 34 条混在 unknown 里，包括 `cron:run-finished` / `shell:output` /
 * `terminal:output` / `chat:session-updated` / `sync:run-progress` / `fs:file-changed`
 * / `api:quota-update` / `update:available` 这些明显是推送的名字。
 * 它们把「缺口」数字虚高了三分之一。
 */
function readEventChannels() {
  const src = readFileSync(
    join(ROOT, 'src/renderer/src/lib/ipc/messagepack-channel-routing.ts'),
    'utf8'
  )
  const start = src.indexOf('MESSAGEPACK_EVENT_CHANNELS')
  if (start < 0) return new Set()
  const open = src.indexOf('[', start)
  let depth = 0
  let end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++
    else if (src[i] === ']') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = src.slice(open, end + 1)
  const out = new Set()
  const re = /'([^']+)'|"([^"]+)"/g
  let m
  while ((m = re.exec(body)) !== null) out.add(m[1] ?? m[2])
  return out
}

const EVENT_CHANNELS = readEventChannels()


/**
 * 副作用黑名单：这些通道**打一次就产生真实副作用**，不能当普通请求打。
 *
 * 2026-11-10 事故：无差别打 333 条，`fs:select-file` / `fs:select-save-file` /
 * `fs:select-folder` 在 `src/tauri/src/dialog.rs` 里是真实现（`blocking_pick_*`），
 * 结果每次跑探针都往桌面上堆模态对话框 —— 跑两轮就攒了 7 个，还都是模态的，
 * 一直挡着主窗口，只能手动关。
 *
 * 判据：**会让用户看见新窗口 / 启动新进程 / 改动磁盘或数据库**的，一律跳过。
 * 这些通道是否可用，靠人点一次验，或者靠源码核对，不靠探针。
 */
const SIDE_EFFECT = [
  // 原生文件对话框（阻塞式，会弹模态窗口）
  'fs:select-file',
  'fs:select-save-file',
  'fs:select-folder',
  // 启动程序 / 打开窗口
  'launcher:open',
  'launcher:open-file-search',
  'launcher:hide',
  'ssh-window:open',
  'session-window:open',
  'session-window:focus-if-open',
  'window:capture-region',
  // 真执行命令
  'shell:exec',
  'shell:abort',
  'terminal:create',
  'terminal:input',
  'terminal:kill',
  // 改磁盘 / 改数据库
  'fs:write-file',
  'fs:write-file-binary',
  'fs:mkdir',
  'fs:delete',
  'fs:move',
  'fs:watch-file',
  'fs:watch-dir',
  'db/messages-save',
  'db/sessions-save',
]

/** 前缀命中即跳过：这些域整块都属于「会动真东西」。 */
const SIDE_EFFECT_PREFIX = [
  'process:', // spawn / kill / write 会起进程
  'image:persist', // 落盘
  'extension:install',
  'plugin:install',
  'skills:install',
]

/**
 * 前缀里**只读**的那几条要放行：`cron:list` / `cron:runs` / `cron:runs`
 * 这些是查询，打一次只是读状态。整块拉黑会把 20 多条可测通道误伤。
 */
const READ_ONLY_EXEMPT = [
  'process:list',
  'process:status',
  'cron:list',
  'cron:runs',
  'cron:run-detail',
  'browser:emulation-status',
]

function hasSideEffect(channel) {
  if (READ_ONLY_EXEMPT.includes(channel)) return false
  if (SIDE_EFFECT.includes(channel)) return true
  return SIDE_EFFECT_PREFIX.some((p) => channel.startsWith(p))
}

const skipped = channels.filter((c) => hasSideEffect(c.channel))
const eventRows = channels.filter((c) => !hasSideEffect(c.channel) && EVENT_CHANNELS.has(c.channel))
const toProbe = channels.filter(
  (c) => !hasSideEffect(c.channel) && !EVENT_CHANNELS.has(c.channel)
)

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('没有找到 page target')
const ws = new WebSocket(page.webSocketDebuggerUrl)

/**
 * 「未知」判定：worker 兜底会说 `Unsupported method`；壳侧没有落点会报「没有实现」。
 *
 * ## 为什么不能只写 `not found`（2026-11-10 修正，导致 5 条 SSH 虚报缺口）
 *
 * 原正则里那条裸 `not found` 把 **`Connection not found`** 也吃了 —— 那是
 * `ssh-fs-handlers.ts` 在**通道真实存在**、只是探针没传 connectionId 时抛的业务错误。
 * 于是 `ssh:fs:write-file` / `delete` / `mkdir` / `move` / `write-file-binary` 五条
 * 全被算成「壳侧没实现」，虚高 5 条缺口。
 *
 * 判据要卡在「**不存在的东西是方法**」这个语义上，所以：
 *   - `Unsupported method` / `Unknown channel` / `未实现` —— 方法/通道层面缺失 ✅
 *   - `Method not found` / `No handler registered for ...` —— 同上 ✅
 *   - `Connection not found` / `Session not found` / `Command "x" not found` —— 业务对象缺失 ❌
 *
 * 用 `NON_EXISTENT_OBJECT` 先剔除这些业务错误，再用 `UNKNOWN` 判通道缺失。
 */
const NON_EXISTENT_OBJECT =
  /Connection not found|Session not found|Command "[^"]*" not found|Agent not found|Project not found|File not found|ENOENT/i

const UNKNOWN =
  /Unsupported method|Unknown channel|no handler|Method not found|未实现|在壳侧没有实现|sidecar 未实现方法/i

const results = new Map()
const pending = new Map() // id -> { resolve, timer, entry }
let seq = 0

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  const slot = pending.get(msg.id)
  if (!slot) return
  pending.delete(msg.id)
  clearTimeout(slot.timer)
  slot.resolve(msg.result?.result?.value)
}

await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = (e) => reject(new Error(`CDP 连接失败: ${e?.message ?? e}`))
})

/** 打一条通道，返回 `{ok, unknown, detail}`。 */
function call(channel) {
  return new Promise((resolve) => {
    const id = ++seq
    const expr = `(async()=>{try{const r=await window.api.invoke(${JSON.stringify(channel)},{});const s=JSON.stringify(r);return JSON.stringify({ok:true,preview:(s??'null').slice(0,90)})}catch(e){return JSON.stringify({ok:false,err:String(e&&(e.message||e))})}})()`
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, unknown: false, detail: '单条超时（跳过）' })
    }, PER_CALL_TIMEOUT)
    pending.set(id, { resolve: (raw) => {
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = { ok: false, err: String(raw).slice(0, 90) }
      }
      const err = String(parsed.err ?? '')
      // 业务对象不存在（连接/会话/命令/文件）≠ 通道没实现，先剔掉，别算进缺口。
      const unknown = !parsed.ok && !NON_EXISTENT_OBJECT.test(err) && UNKNOWN.test(err)
      resolve({ ok: parsed.ok, unknown, detail: parsed.ok ? parsed.preview : parsed.err })
    }, timer })
    ws.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression: expr, awaitPromise: true, returnByValue: true },
      })
    )
  })
}

/** 固定并发池：太快会把 worker 的 dispatchSlots 打满，结果全是 quota 错误。 */
let cursor = 0
async function worker() {
  while (cursor < toProbe.length) {
    const item = toProbe[cursor++]
    results.set(item.channel, { ...item, ...(await call(item.channel)) })
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker))
ws.close()

// 被跳过的通道单独记账：它们不是「缺口」，是「探针不敢打」。
for (const c of skipped) {
  results.set(c.channel, {
    ...c,
    ok: false,
    unknown: false,
    skipped: true,
    detail: '副作用黑名单：需人工验证或源码核对，探针不实际执行',
  })
}

// 事件通道同样不进结果统计 —— 它们没有 invoke 落点，打必然失败。
const eventSet = new Set(eventRows.map((c) => c.channel))

const all = [...results.values()]
const live = all.filter((r) => r.ok)
const skippedRows = all.filter((r) => r.skipped)
// 跳过项既不是「有响应」也不是「缺口」，必须单独扣掉，否则数字又会虚高。
const probed = all.filter((r) => !r.skipped)
const unknown = probed.filter((r) => !r.ok && r.unknown)
const failed = probed.filter((r) => !r.ok && !r.unknown)

if (AS_JSON) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        // `total` 用**声明总数**（含事件与跳过），保证「分项之和 = 总数」能平账。
        // 曾经的坑：写 `all.length`（已扣事件），于是 196+25+41+47+24 = 333 对不上 292，
        // 看起来像丢了两条通道，实际只是分母口径不一致。
        total: channels.length,
        probed: all.length,
        live: live.length,
        skipped: skippedRows,
        unknown,
        failed,
        // 事件通道单列：既不算「有响应」，也不算缺口。
        events: [...eventSet],
      },
      null,
      2
    ),
    'utf8'
  )
  console.log(
    `已写入 ${OUT_PATH}：总数 ${all.length}，有响应 ${live.length}，跳过 ${skippedRows.length}（副作用），事件 ${eventSet.size}（单向推送），未知 ${unknown.length}，其它失败 ${failed.length}`
  )
} else {
  console.log(
    `通道声明总数 ${all.length}｜有响应 ${live.length}｜跳过 ${skippedRows.length}（副作用）｜事件 ${eventSet.size}（单向推送）｜未知 ${unknown.length}｜其它失败 ${failed.length}\n`
  )
  console.log('── 未知/未实现 ──')
  for (const r of unknown) console.log(`  ${r.channel.padEnd(34)} ${String(r.detail).slice(0, 70)}`)
  console.log('\n── 其它失败（多为参数不对，不代表通道缺失）──')
  for (const r of failed) console.log(`  ${r.channel.padEnd(34)} ${String(r.detail).slice(0, 70)}`)
  console.log('\n── 已跳过（副作用黑名单：需人工验证，不算缺口）──')
  for (const r of skippedRows) console.log(`  ${r.channel}`)
  console.log('\n── 事件通道（壳→渲染层单向推送，没有 invoke 落点，不算缺口）──')
  for (const c of [...eventSet].sort()) console.log(`  ${c}`)
}
