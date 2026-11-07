#!/usr/bin/env node
/**
 * ipc-runtime-gap.mjs —— 从壳日志反推「运行时真实 IPC 缺口」。
 *
 * 为什么需要这个脚本：
 *   `ipc-gap-scan.mjs` 是**静态**扫描，只认代码里的字符串字面量。
 *   调用方一旦藏在动态拼接里（`IPC[someVar]`、store 里的循环注册），
 *   静态匹配天然抓不到。实测 11-04~11-07 日志里真实报错 106 条，
 *   静态只报 68 条 —— 差 38 条，全是这类盲区。
 *
 * 两类信号（壳代码见 src/tauri/src/bridge.rs）：
 *   `未登记 channel`  —— 壳侧没有专门分支，走兜底转发（不一定失败）
 *   `兜底猜错 … worker 不认识` —— 兜底也失败，用户点了没反应
 *
 * 核心输出是 W/X 判定：
 *   W = worker 真的注册了兜底目标 ⇒ 只差壳侧接线，可以低成本修
 *   X = worker 也没这个方法        ⇒ 能力根本不存在，改名救不了
 *
 * 用法：
 *   node scripts/probes/ipc-runtime-gap.mjs
 *   node scripts/probes/ipc-runtime-gap.mjs --json
 *   node scripts/probes/ipc-runtime-gap.mjs --log <path>   # 指定单个日志
 *   node scripts/probes/ipc-runtime-gap.mjs --data-dir <path>
 *
 * 不需要壳在跑 —— 直接读已落盘的日志。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')

const args = process.argv.slice(2)
const asJson = args.includes('--json')
/**
 * `--domain ssh` 只看一个域。
 *
 * 为什么要这个：X 类只打印前 25 条，域内缺口全貌就看不见了。
 * 排期时问「这个域还剩几条」是常事，不能每次都靠肉眼从 top25 里扒。
 */
const domainFilter = argValue('--domain')

function argValue(flag) {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null
}

/** 默认数据目录：优先 dev 隔离目录（T-052 之后开发一律落这里）。 */
function resolveLogDir() {
  const explicitLog = argValue('--log')
  if (explicitLog) {
    const abs = path.resolve(explicitLog)
    if (!fs.existsSync(abs)) fail(`日志不存在: ${abs}`)
    return { kind: 'file', target: abs }
  }

  const explicitDir = argValue('--data-dir')
  const dataDir = explicitDir
    ? path.resolve(explicitDir)
    : path.join(os.homedir(), '.wishful-claw-tauri-dev')

  const logDir = explicitDir ? dataDir : path.join(dataDir, 'logs')
  if (!fs.existsSync(logDir)) {
    fail(
      `找不到日志目录: ${logDir}\n` +
        `  先跑一次 dev 壳（npm run dev:tauri），或用 --log / --data-dir 指定路径。`
    )
  }
  return { kind: 'dir', target: logDir }
}

function fail(msg) {
  console.error(`\n[ipc-runtime-gap] ${msg}\n`)
  process.exit(1)
}

// ── 1. 收集日志行 ────────────────────────────────────────────────

const source = resolveLogDir()
const files =
  source.kind === 'file'
    ? [source.target]
    : fs
        .readdirSync(source.target)
        .filter((f) => f.endsWith('.log'))
        .map((f) => path.join(source.target, f))
        .sort()

if (files.length === 0) fail(`日志目录里没有 .log 文件: ${source.target}`)

// ── 2. 解析两类信号 ──────────────────────────────────────────────
//
// 真实日志形态（2026-11-07 实测）：
//   [2026-11-07T02:08:00.851Z] [WARN] [bridge] 未登记 channel `ssh:fs:list-dir`，兜底转发为 `ssh/fs-list-dir`
//   [2026-11-07T02:08:00.900Z] [INFO] [bridge] 兜底猜错 ssh:fs:list-dir → ssh/fs-list-dir：worker 不认识这个方法（Unsupported method: ssh/fs-list-dir）

const RE_UNREGISTERED = /未登记 channel [`'"]([^`'"]+)[`'"]/
const RE_GUESS_FAILED = /兜底猜错\s+(\S+)\s*→\s*(\S+?)[：:].*?Unsupported method/

const unregistered = new Map() // channel -> count
const failed = new Map() // channel -> { count, guess }

for (const file of files) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.includes('未登记 channel')) {
      const m = line.match(RE_UNREGISTERED)
      if (m) unregistered.set(m[1], (unregistered.get(m[1]) ?? 0) + 1)
    }
    if (line.includes('兜底猜错')) {
      const m = line.match(RE_GUESS_FAILED)
      if (m) {
        const entry = failed.get(m[1]) ?? { count: 0, guess: m[2] }
        entry.count += 1
        failed.set(m[1], entry)
      }
    }
  }
}

if (unregistered.size === 0 && failed.size === 0) {
  console.log(`\n读到的日志文件: ${files.length} 个`)
  console.log(`[ipc-runtime-gap] 没有发现未登记 / 兜底猜错记录 —— 要么日志被轮转清空，要么壳确实全部接上了。\n`)
  process.exit(0)
}

// ── 3. 读 worker 实际注册的方法表 ────────────────────────────────
//
// 判定「worker 有没有这个方法」必须按 Register("...") 在 src/runtime **全树**搜，
// 不能猜目录（T-088 踩过：把 worker 目录写成 src\worker 导致零命中）。

function collectRegisteredMethods() {
  const runtimeRoot = path.join(REPO_ROOT, 'src', 'runtime')
  const methods = new Set()
  if (!fs.existsSync(runtimeRoot)) return methods

  const seen = new Set()
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        // 跳过构建产物
        if (e.name === 'obj' || e.name === 'bin' || e.name === 'node_modules') continue
        walk(full)
        continue
      }
      if (!e.name.endsWith('.cs')) continue
      if (seen.has(full)) continue
      seen.add(full)
      let text
      try {
        text = fs.readFileSync(full, 'utf8')
      } catch {
        continue
      }
      // Register("x/y") 与 Register<...>("x/y") 两种形态都要认
      const re = /Register\s*(?:<[^>]*>)?\s*\(\s*"([^"]+)"/g
      let m
      while ((m = re.exec(text)) !== null) methods.add(m[1])
    }
  }
  walk(runtimeRoot)
  return methods
}

const registered = collectRegisteredMethods()

// ── 4. 汇总 ─────────────────────────────────────────────────────

const totalUnregisteredCalls = [...unregistered.values()].reduce((a, b) => a + b, 0)
const totalFailedCalls = [...failed.values()].reduce((a, v) => a + v.count, 0)
const rescuedCalls = totalUnregisteredCalls - totalFailedCalls

const rows = [...failed.entries()]
  .map(([channel, info]) => {
    const domain = channel.split(':')[0]
    const workerHas = registered.has(info.guess)
    return {
      channel,
      domain,
      count: info.count,
      guess: info.guess,
      workerHas,
      verdict: workerHas ? 'W' : 'X',
    }
  })
  .sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel))

const byDomain = new Map()
for (const r of rows) {
  const d = byDomain.get(r.domain) ?? { domain: r.domain, calls: 0, channels: 0, w: 0, x: 0 }
  d.calls += r.count
  d.channels += 1
  if (r.verdict === 'W') d.w += 1
  else d.x += 1
  byDomain.set(r.domain, d)
}
const domainRows = [...byDomain.values()].sort((a, b) => b.calls - a.calls)

// ── 5. 输出 ─────────────────────────────────────────────────────

if (asJson) {
  console.log(
    JSON.stringify(
      {
        logFiles: files.length,
        workerRegisteredMethods: registered.size,
        unregistered: { calls: totalUnregisteredCalls, channels: unregistered.size },
        failed: { calls: totalFailedCalls, channels: failed.size },
        rescuedCalls,
        byDomain: domainRows,
        rows,
      },
      null,
      2
    )
  )
  process.exit(0)
}

console.log('')
console.log(`读到的日志文件      ${files.length} 个`)
console.log(`worker 已注册方法   ${registered.size} 个（src/runtime 全树 Register("...")）`)
console.log('')
console.log('── 运行时信号 ──────────────────────────────────────────')
console.log(`未登记 channel      ${String(totalUnregisteredCalls).padStart(4)} 次 / ${unregistered.size} 条通道   （走兜底转发）`)
console.log(`兜底猜错            ${String(totalFailedCalls).padStart(4)} 次 / ${failed.size} 条通道   （用户点了没反应）`)
console.log(`兜底救回            ${String(rescuedCalls).padStart(4)} 次              （worker 认识，只是壳没登记分支）`)
console.log('')
console.log('── 按域（失败调用次数降序）─────────────────────────────')
console.log('  域              失败次数   通道数    W(只差接线)  X(真缺能力)')
console.log('  ─────────────  ────────  ──────  ──────────  ──────────')
for (const d of domainRows) {
  console.log(
    `  ${d.domain.padEnd(14)}  ${String(d.calls).padStart(6)}  ${String(d.channels).padStart(6)}  ${String(d.w).padStart(10)}  ${String(d.x).padStart(10)}`
  )
}

const wRowsRaw = rows.filter((r) => r.verdict === 'W')
const xRowsRaw = rows.filter((r) => r.verdict === 'X')

// --domain 过滤：只看一个域的缺口全貌（X 类默认只打前 25 条，排期时要看全）
const inDomain = (r) => !domainFilter || r.channel.split(':')[0] === domainFilter
const wRows = wRowsRaw.filter(inDomain)
const xRows = xRowsRaw.filter(inDomain)

if (domainFilter) {
  console.log('')
  console.log(`（--domain ${domainFilter}：只列该域的缺口）`)
}

console.log('')
console.log(`── W 类：worker 已注册，只差壳侧接线（${wRows.length} 条）────────`)
if (wRows.length === 0) {
  console.log('  （无）')
} else {
  for (const r of wRows) console.log(`  ${String(r.count).padStart(3)}  ${r.channel}  →  ${r.guess}  ✅`)
}

console.log('')
console.log(`── X 类：worker 也没这个方法，改名救不了（${xRows.length} 条）──`)
const xLimit = domainFilter ? xRows.length : 25
console.log(
  domainFilter
    ? '  补这些必须「实现能力」，不是「加一行转发」。全部列出：'
    : '  补这些必须「实现能力」，不是「加一行转发」。前 25 条：'
)
for (const r of xRows.slice(0, xLimit)) console.log(`  ${String(r.count).padStart(3)}  ${r.channel}`)
if (xRows.length > xLimit) console.log(`  … 另外 ${xRows.length - xLimit} 条（--json 看全量）`)

console.log('')
if (xRows.length > 0) {
  console.log(`结论：${xRows.length}/${rows.length} 是 X 类。静态扫描（ipc-gap-scan.mjs）看不到这批，`)
  console.log('      因为调用方藏在动态拼接里。补缺口只能按能力排期，不能按「加映射」估工。')
} else {
  console.log('结论：全部是 W 类 —— 接线即可，不需要实现新能力。')
}
console.log('')
