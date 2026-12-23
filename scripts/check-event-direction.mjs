// 事件方向守卫（T-100）。
//
// 为什么要有这个文件：事件这条路**错了不会报错**。
//   · 渲染层订阅了壳从不发的名字 → 功能静默不响应；
//   · 壳发了渲染层订阅时解不开的编码 → 同上；
//   · 渲染层 `on()` 里有两种入口（`ipcClient.on` 按名单自动走 msgpack 后缀，
//     `window.api.on` 走 shim 的另一条路），两者契约不同，写错就是死路。
// 这类缺陷在界面上只表现为「点了没反应」，靠人肉 review 一定漏。
//
// 五条判据（全部机器化，失败即退出非零）：
//   ① TS 侧 MESSAGEPACK_EVENT_CHANNELS ↔ Rust 侧 MESSAGEPACK_EVENTS 逐字一致
//      （即 `scripts/check-msgpack-events.mjs`；它此前存在但**没人调用**，形同虚设）
//   ② Rust 侧字面 emit：名字在名单内 ⇒ 必须带 `:msgpack` 后缀；不在名单内 ⇒ 不许带
//   ③ 渲染层 `ipcClient.on(...)` 解析出的事件名必须在 channels.ts 或字面量里可解析
//   ④ 渲染层 `window.api.on(name)`：name 在名单内 ⇒ 必须进 API_ON_ALLOW（逐条写理由）
//   ⑤ 渲染层不许自己拼 `:msgpack` 后缀（ipcClient.on 已经做了，写两层就是死订阅）
//
// 用法：node scripts/check-event-direction.mjs
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src/renderer/src')
const RUST = join(ROOT, 'src/tauri/src')
const SKIP = new Set(['node_modules', 'dist', 'dist-renderer', 'target'])

const problems = []

function walk(dir, ext, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) walk(p, ext, out)
    } else if (ext.some((x) => e.name.endsWith(x))) out.push(p)
  }
  return out
}

const rel = (p) => relative(ROOT, p).replace(/\\/g, '/')

// ── ① 名单一致 ──
const msgpackCheck = spawnSync(process.execPath, [join(ROOT, 'scripts/check-msgpack-events.mjs')], {
  cwd: ROOT,
  encoding: 'utf8'
})
if (msgpackCheck.status !== 0) {
  problems.push(
    `① TS/Rust 事件名单不一致：\n${(msgpackCheck.stdout || '').trim()}\n${(msgpackCheck.stderr || '').trim()}`
  )
}

// ── 名单（TS 侧为真源） ──
const routingText = readFileSync(join(SRC, 'lib/ipc/messagepack-channel-routing.ts'), 'utf8')
const evStart = routingText.indexOf('MESSAGEPACK_EVENT_CHANNELS')
const evEnd = routingText.indexOf('])', evStart)
const eventSet = new Set(
  [...routingText.slice(evStart, evEnd).matchAll(/'([a-z0-9:-]+)'/g)].map((m) => m[1])
)

// ── channels.ts 常量表 ──
const channelsText = readFileSync(join(SRC, 'lib/ipc/channels.ts'), 'utf8')
const constMap = new Map()
for (const m of channelsText.matchAll(/^\s*([A-Z][A-Z0-9_]*):\s*'([^']+)'/gm)) {
  constMap.set(m[1], m[2])
}

// ── ② Rust 侧字面 emit ──
//
// 允许的例外只有一条：`agent:stream:msgpack`。stream 走独立分支（原始字节直送），
// 故意不进名单，所以它带后缀是合法的。
const EMIT_ALLOW = new Set(['agent:stream:msgpack'])

// 名单内却按**裸名**发的，逐条登记（键 = 事件名，值 = 理由）。
// 只有「壳侧发裸 JSON、渲染侧也裸收」这一种闭环可以登记；单边偏离不允许。
const RAW_EMIT_ALLOW = new Map([
  [
    'window:maximized',
    'shim 没有 MessagePack 解码器，`window.api.on` 是原生 listen 裸收；' +
      '壳侧 main.rs 就按裸 JSON 发 bool —— 单事件闭环，不要改成 :msgpack（会两边都断）。'
  ]
])
const rustConsts = new Map()
for (const f of walk(RUST, ['.rs'])) {
  const text = readFileSync(f, 'utf8')
  for (const m of text.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*:\s*&str\s*=\s*"([^"]+)"/g)) {
    rustConsts.set(m[1], m[2])
  }
}

for (const f of walk(RUST, ['.rs'])) {
  const lines = readFileSync(f, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith('//')) continue
    const m = /\.emit\(\s*"([^"]+)"/.exec(line)
    if (!m) continue
    const name = m[1]
    if (EMIT_ALLOW.has(name)) continue
    const base = name.endsWith(':msgpack') ? name.slice(0, -':msgpack'.length) : name
    const inList = eventSet.has(base)
    const hasSuffix = name.endsWith(':msgpack')
    if (inList && !hasSuffix && !RAW_EMIT_ALLOW.has(name)) {
      problems.push(
        `② ${rel(f)}:${i + 1} 发 \`${name}\` 是裸名，但它在名单内 ⇒ 渲染层订阅的是 \`${name}:msgpack\`，收不到。`
      )
    }
    if (!inList && hasSuffix) {
      problems.push(
        `② ${rel(f)}:${i + 1} 发 \`${name}\` 带 \`:msgpack\` 后缀，但它不在名单内 ⇒ 渲染层订阅裸名，收不到。`
      )
    }
  }
}

// ── ② 补充：本仓独有更新事件不得回到 MessagePack 名单 ──
//
// 更新链由壳侧 updater 直接发裸 JSON，渲染层 use-app-updater 也用 window.api.on
// 裸名订阅。一旦谁把事件加回名单，shim 就会把订阅名改成 `:msgpack`，
// 表现是下载进度永远不刷新、下载完成也不弹窗 —— 静默失效。
for (const name of [
  'update:available',
  'update:download-progress',
  'update:downloaded',
  'update:error'
]) {
  if (eventSet.has(name)) {
    problems.push(
      `② \`${name}\` 不允许进入 MessagePack 名单：壳侧 updater 发裸 JSON，` +
        '渲染层 window.api.on 也按裸名订阅；进名单会让订阅名变成 :msgpack，永远收不到。'
    )
  }
}

// ── ③⑤ 渲染层 ipcClient.on 解析 ──
const IPC_ON = /\.on(?:String|MessagePack)?\(\s*(IPC\.[A-Z0-9_]+|'([^']+)'|"([^"]+)")/g
for (const f of walk(SRC, ['.ts', '.tsx'])) {
  const lines = readFileSync(f, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('api.on') || lines[i].includes('api.once')) continue // ④ 单独查
    IPC_ON.lastIndex = 0
    let m
    while ((m = IPC_ON.exec(lines[i]))) {
      const raw = m[1]
      if (raw.startsWith('IPC.')) {
        if (!constMap.has(raw.slice(4))) {
          problems.push(`③ ${rel(f)}:${i + 1} 常量 \`${raw}\` 在 channels.ts 里找不到`)
        }
        continue
      }
      const name = m[2] ?? m[3]
      if (name.endsWith(':msgpack')) {
        problems.push(
          `⑤ ${rel(f)}:${i + 1} 自己写了 \`${name}\` —— \`ipcClient.on\` 对名单内的 channel 会自动加后缀，写两层永远收不到。`
        )
      }
    }
  }
}

// ── ④ window.api.on 的名单内事件 ──
//
// `window.api.on` 在 Electron 里走 preload 的 `onMessagePackEvent`（订阅 `name:msgpack` 并解码），
// 在 Tauri 里走 shim 的原生 listen（裸名、不解码）。两者对不上时**不会报错**，只是收不到。
// 所以名单内的事件出现在 api.on 上，必须显式登记并写清楚为什么安全。
const API_ON_ALLOW = new Map([
  [
    'window:maximized',
    '壳侧 main.rs 按裸 JSON 发（bool），shim 的 api.on 裸收 —— 闭环一致。' +
      '⚠️ 不要改用 ipcClient.on：那会去订阅 `window:maximized:msgpack`，永远收不到。'
  ]
])
// update:* 不在这张白名单里，因为它们**不在** MessagePack 名单内：壳侧 updater
// 发裸 JSON，window.api.on 也订阅裸名 —— 既不需要改名，也不需要解码。
const API_ON = /\bapi\.(on|once)(?:<[^>]*>)?\(\s*(?:'([^']+)'|"([^"]+)"|IPC\.([A-Z0-9_]+))/g
const apiOnHits = []
for (const f of walk(SRC, ['.ts', '.tsx'])) {
  const lines = readFileSync(f, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    API_ON.lastIndex = 0
    let m
    while ((m = API_ON.exec(lines[i]))) {
      const name = m[2] ?? m[3] ?? constMap.get(m[4])
      if (!name) continue
      apiOnHits.push({ name, where: `${rel(f)}:${i + 1}` })
      if (eventSet.has(name) && !API_ON_ALLOW.has(name)) {
        problems.push(
          `④ ${rel(f)}:${i + 1} \`window.api.on('${name}')\` —— 它在 msgpack 名单内，` +
            `Electron 口径发的是 \`${name}:msgpack\`，Tauri shim 裸订阅收不到。` +
            `要么改用 ipcClient.on，要么在 API_ON_ALLOW 里登记并说明壳侧是按裸 JSON 发。`
        )
      }
    }
  }
}

// ── 输出 ──
if (problems.length) {
  console.log(`事件方向守卫失败（${problems.length} 条）：\n`)
  for (const p of problems) console.log(`  ✗ ${p}`)
  process.exit(1)
}

console.log(
  `事件方向守卫通过：名单 ${eventSet.size} 个事件；` +
    `window.api.on 调用点 ${apiOnHits.length} 个（名单内白名单 ${API_ON_ALLOW.size} 条）。`
)
