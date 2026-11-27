// 校验 `src/tauri/src/events.rs` 的 MessagePack 事件名单与渲染层
// `messagepack-channel-routing.ts` 的 MESSAGEPACK_EVENT_CHANNELS **逐字一致**。
//
// 为什么必须自动校验：两边跑偏不会报错、不会崩溃，只会让一批实时推送
// 「安静地收不到」。这类问题在界面上表现为「功能好像没反应」，排查成本极高。
// 所以宁可让 CI 拦住，也不要靠人肉比对。
//
// 用法：node scripts/check-msgpack-events.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const TS_FILE = join(root, 'src/renderer/src/lib/ipc/messagepack-channel-routing.ts')
const RS_FILE = join(root, 'src/tauri/src/events.rs')
const SHIM_FILE = join(root, 'src/tauri/shim/api-shim.js')

/** 从 TS 的 Set 字面量里抠出事件名。 */
function readTsList() {
  const text = readFileSync(TS_FILE, 'utf8')
  const start = text.indexOf('MESSAGEPACK_EVENT_CHANNELS')
  if (start < 0) throw new Error(`在 ${TS_FILE} 里找不到 MESSAGEPACK_EVENT_CHANNELS`)
  const end = text.indexOf('])', start)
  if (end < 0) throw new Error('Set 字面量没有正常闭合')
  const segment = text.slice(start, end)
  return [...segment.matchAll(/'([a-z0-9:-]+)'/g)].map((m) => m[1])
}

/** 从 Rust 的 const 数组里抠出事件名。只认「整行一个带引号字符串」的写法。 */
function readRustList() {
  const text = readFileSync(RS_FILE, 'utf8')
  const start = text.indexOf('MESSAGEPACK_EVENTS')
  if (start < 0) throw new Error(`在 ${RS_FILE} 里找不到 MESSAGEPACK_EVENTS`)
  const end = text.indexOf('];', start)
  if (end < 0) throw new Error('数组没有正常闭合')
  const segment = text.slice(start, end)
  return [...segment.matchAll(/^\s*"([a-z0-9:-]+)",\s*$/gm)].map((m) => m[1])
}

/** 从 shim 的 Set 字面量里抠出事件名（T-131：第三份副本）。 */
function readShimList() {
  const text = readFileSync(SHIM_FILE, 'utf8')
  const start = text.indexOf('MESSAGEPACK_EVENT_NAMES')
  if (start < 0) throw new Error(`在 ${SHIM_FILE} 里找不到 MESSAGEPACK_EVENT_NAMES`)
  const end = text.indexOf('])', start)
  if (end < 0) throw new Error('shim 的 Set 字面量没有正常闭合')
  const segment = text.slice(start, end)
  return [...segment.matchAll(/'([a-z0-9:-]+)'/g)].map((m) => m[1])
}

const ts = readTsList()
const rs = readRustList()
const shim = readShimList()

const tsSet = new Set(ts)
const rsSet = new Set(rs)
const shimSet = new Set(shim)

const onlyTs = [...tsSet].filter((n) => !rsSet.has(n))
const onlyRs = [...rsSet].filter((n) => !tsSet.has(n))

// shim 的映射表（T-131）：决定 `window.api.on(基础名)` 会不会被翻成 `基础名:msgpack`。
// 漏一条 = 那条事件在 Tauri 下用基础名订阅收不到；多一条 = 订了个壳不发的名字。
const shimMissing = [...rsSet].filter((n) => !shimSet.has(n))
const shimExtra = [...shimSet].filter((n) => !rsSet.has(n))

// 重复项也要查：Set 语义下重复无害，但说明有人手工改过列表却没对齐。
const dupTs = ts.filter((n, i) => ts.indexOf(n) !== i)
const dupRs = rs.filter((n, i) => rs.indexOf(n) !== i)
const dupShim = shim.filter((n, i) => shim.indexOf(n) !== i)

let failed = false

if (onlyTs.length) {
  failed = true
  console.error(`✗ 渲染层有、Rust 缺 ${onlyTs.length} 个：`)
  for (const n of onlyTs) console.error(`    - ${n}`)
}
if (onlyRs.length) {
  failed = true
  console.error(`✗ Rust 有、渲染层缺 ${onlyRs.length} 个：`)
  for (const n of onlyRs) console.error(`    + ${n}`)
}
if (shimMissing.length) {
  failed = true
  console.error(`✗ shim 漏了 ${shimMissing.length} 个（这些事件在 Tauri 下用基础名订阅收不到）：`)
  for (const n of shimMissing) console.error(`    - ${n}`)
}
if (shimExtra.length) {
  failed = true
  console.error(`✗ shim 多了 ${shimExtra.length} 个（会去订壳不发的名字）：`)
  for (const n of shimExtra) console.error(`    + ${n}`)
}
if (dupTs.length) {
  failed = true
  console.error(`✗ 渲染层名单有重复：${[...new Set(dupTs)].join(', ')}`)
}
if (dupRs.length) {
  failed = true
  console.error(`✗ Rust 名单有重复：${[...new Set(dupRs)].join(', ')}`)
}
if (dupShim.length) {
  failed = true
  console.error(`✗ shim 名单有重复：${[...new Set(dupShim)].join(', ')}`)
}

if (failed) {
  console.error(
    '\n三份必须逐字一致，否则那批事件在壳下会「发了但没人收」。\n' +
      '改完请同步 `src/tauri/src/events.rs`、`messagepack-channel-routing.ts`\n' +
      '与 `src/tauri/shim/api-shim.js`。'
  )
  process.exit(1)
}

console.log(`✓ MessagePack 事件名单一致（${tsSet.size} 个，Rust / 渲染层 / shim 三方）`)
