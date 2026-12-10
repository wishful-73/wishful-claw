#!/usr/bin/env node
// 巡检不得打扰用户 —— 源码级回归（需求 #14）。
//
// 为什么这条要用「读源码」而不是普通单测：
// 被测行为是「后台巡检失败时**不**广播 update:error」。要真跑一遍 `run()` 得造出
// `AppHandle` + tauri 配置 + 一个会超时的 endpoint，成本高到没人会维护；而它出错的
// 方式又极其简单 —— 有人图省事在巡检路径上再调一次 `emit_error`。
//
// 这个 bug 的后果不轻：渲染层 `App.tsx` L251-256 对 error 相位**不查 silent**，
// 收到就 `toast.error` + 弹窗。巡检每 6 小时碰上一次网络抖动，就是每 6 小时
// 抢一次用户焦点 —— 正好是这个需求存在要避免的事。
//
// 做法：确认 `fail()` 里那个 `if silent` 分支在 `emit_error` **之前**就 return 了。
// 不追求解析 Rust，只钉住这一段的形状；改坏了会红，改对了换个写法也仍然绿。

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(process.cwd())
const FILE = 'src/tauri/src/updater/check.rs'

let checks = 0
const failures = []

function ok(condition, message) {
  checks++
  if (!condition) failures.push(message)
}

const text = readFileSync(resolve(ROOT, FILE), 'utf8')

// ── 1. fail() 存在 ────────────────────────────────────────────────────
const failStart = text.indexOf('fn fail(')
ok(failStart !== -1, `${FILE} 里找不到 fn fail( —— 巡检失败的收口没了`)

if (failStart !== -1) {
  // 取到下一个顶层项为止，够用且不依赖花括号配平。
  const after = text.slice(failStart)
  const endMarkers = ['\n/// `silent`', '\nasync fn run(', '\nfn no_update_result(']
  const end = endMarkers.map((m) => after.indexOf(m)).filter((i) => i > 0).sort((a, b) => a - b)[0] ?? after.length
  const body = after.slice(0, end)

  const silentAt = body.indexOf('if silent {')
  const emitAt = body.indexOf('emit_error(')
  const logAt = body.indexOf('巡检失败（不打扰用户）')

  // ── 2. 必须分成 silent / 非 silent 两条路 ──────────────────────────
  ok(silentAt !== -1, 'fail() 里没有 `if silent` 分支 —— 巡检和主动检查被合回一条路了')

  // ── 3. silent 分支必须在 emit_error 之前 return ────────────────────
  ok(emitAt !== -1, 'fail() 里没有 emit_error —— 主动检查失败将不再有任何反馈（需求 #13 回退）')

  if (silentAt !== -1 && emitAt !== -1) {
    ok(
      silentAt < emitAt,
      '`if silent` 分支排在 emit_error 之后 —— 巡检失败会走到广播，弹窗抢焦点'
    )

    const silentBlock = body.slice(silentAt, emitAt)
    ok(
      silentBlock.includes('return'),
      '`if silent` 分支里没有 return —— 会继续往下执行 emit_error，静默失效'
    )
    ok(
      !silentBlock.includes('emit('),
      '`if silent` 分支里出现了 emit —— 巡检又开始广播事件了'
    )
    ok(
      !silentBlock.includes('inner.phase = "error"'),
      '`if silent` 分支里写了 phase = "error" —— 用户点顶栏图标会看到一个凭空的红叉'
    )
  }

  // ── 4. 静默路径要留日志，否则「巡检从没成功过」没人能发现 ──────────
  ok(logAt !== -1, '静默路径没有留日志 —— 巡检长期失败会变成哑巴')
}

// ── 5. run() 的两处失败必须都走 fail()，不能原地 emit_error ───────────
const runStart = text.indexOf('async fn run(')
if (runStart !== -1) {
  const runBody = text.slice(runStart)
  const runEnd = runBody.indexOf('\n/// 一次检查失败')
  const body = runEnd > 0 ? runBody.slice(0, runEnd) : runBody
  ok(
    !body.includes('emit_error('),
    'run() 里直接调了 emit_error —— 绕过了 fail() 的静默判断，巡检失败仍会弹窗'
  )
  ok(
    (body.match(/fail\(/g) ?? []).length >= 2,
    'run() 的失败分支没有全部走 fail()（应有两处：拉清单失败、清单解析失败）'
  )
}

if (failures.length > 0) {
  console.error('[patrol-silent] ✗ 巡检失败会打扰用户：')
  for (const f of failures) console.error(`  ! ${f}`)
  console.error('\n背景：渲染层对 error 相位不查 silent，收到就弹窗。')
  console.error('修法：失败统一走 fail(app, message, silent)，silent 分支只记日志。')
  process.exit(1)
}

console.log(`[patrol-silent] ✓ 巡检失败保持静默（${checks} 条断言）`)
