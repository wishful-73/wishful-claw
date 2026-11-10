// 运行时全覆盖探针：拿 channels.ts 里声明的每条通道，在真壳里各打一次。
//
// 为什么要自己写：仓库里的 ipc-runtime-gap.mjs 只扫 `src/runtime` 的 C# `Register()`，
// **完全不看 sidecar 方法表** ⇒ `ssh/*`(45) 与 `terminal/*`(9) 这些在
// `src/sidecar/runtime.mjs` 里实现的能力，全被判成「能力不存在」。
// 真正的判据只能是「打一次，看它回没回一个非『未知方法』的结果」。
// （见 T-228：这个探针的判据缺陷已登记）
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

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('没有找到 page target')
const ws = new WebSocket(page.webSocketDebuggerUrl)

/** 「未知」判定：worker 兜底会说 `Unsupported method`；壳侧没有落点会报「没有实现」。 */
const UNKNOWN =
  /Unsupported method|not found|Unknown channel|no handler|未实现|不存在|在壳侧没有实现|sidecar 未实现方法/i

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
      const unknown = !parsed.ok && UNKNOWN.test(String(parsed.err ?? ''))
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
  while (cursor < channels.length) {
    const item = channels[cursor++]
    results.set(item.channel, { ...item, ...(await call(item.channel)) })
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker))
ws.close()

const all = [...results.values()]
const live = all.filter((r) => r.ok)
const unknown = all.filter((r) => !r.ok && r.unknown)
const failed = all.filter((r) => !r.ok && !r.unknown)

if (AS_JSON) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify({ total: all.length, live: live.length, unknown, failed }, null, 2),
    'utf8'
  )
  console.log(`已写入 ${OUT_PATH}：总数 ${all.length}，有响应 ${live.length}，未知 ${unknown.length}，其它失败 ${failed.length}`)
} else {
  console.log(`通道声明总数 ${all.length}｜有响应 ${live.length}｜未知 ${unknown.length}｜其它失败 ${failed.length}\n`)
  console.log('── 未知/未实现 ──')
  for (const r of unknown) console.log(`  ${r.channel.padEnd(34)} ${String(r.detail).slice(0, 70)}`)
  console.log('\n── 其它失败（多为参数不对，不代表通道缺失）──')
  for (const r of failed) console.log(`  ${r.channel.padEnd(34)} ${String(r.detail).slice(0, 70)}`)
}
