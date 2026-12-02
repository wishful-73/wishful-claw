/*
 * 诊断日志必须绕过 logLevel 过滤（回归）。
 *
 * 钉死的是一个真实发生过、且**失效时毫无征兆**的 bug：
 *
 *   S-247 的 `memory-monitor` 用 `logInfo` 落内存采样。用户把 `logLevel` 设成
 *   `warn`（默认值还是 `error`）之后，`logInfo` 全部被 `writeLog` 的优先级判断
 *   吞掉 —— 监控在正常跑、采样在正常采、**日志里零条记录**。当时连续 4 小时
 *   没有任何内存数据，而界面上一切正常，没有任何报错。
 *
 * 这类 bug 的代价在于「排查时才发现没数据」，而那时现场已经过去了。所以这里
 * 断言的不是「数字对不对」，而是**两个级别的写盘行为差异**：
 *
 *   ① 普通 `logInfo` 在 minLevel=warn 时**不写**（现状契约，不能顺手改掉）；
 *   ② `writeDiagnosticLog` 在同一个 minLevel 下**必须写**（本次修复的目标）；
 *   ③ `logError` / `logWarn` 仍然照写（修复不能误伤原有行为）。
 *
 * 另外钉一条防滥用约束：`writeDiagnosticLog` 是**故意**绕过过滤的逃生舱，如果
 * 有人拿它当普通日志用，`logLevel` 这个设置就名存实亡了。这个测试文件里同时
 * 记录了它的适用边界（低频遥测），后续如果出现高频调用点，应在这里加断言拦。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  logInfo,
  logWarn,
  logError,
  setLogMinLevel,
  getLogMinLevel,
  writeDiagnosticLog
} from '../../src/host/lib/logger'

// `WISHFULCLAW_DATA_DIR` 必须在**第一次写日志之前**设好。
// logger 的 `logDir` 是惰性初始化的（首次 `getLogDir()` 才解析），所以放在
// import 之后、首次 `logInfo` 之前就够 —— 静态 import 也成立，不需要顶层 await
// （esbuild 的 cjs 输出不支持顶层 await）。
const sandbox = mkdtempSync(join(tmpdir(), 'wishful-diag-log-'))
process.env['WISHFULCLAW_DATA_DIR'] = sandbox

let checks = 0
function check(name: string, condition: boolean): void {
  checks += 1
  assert.ok(condition, name)
  console.log(`  ok  ${name}`)
}

function todayLogPath(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return join(sandbox, 'logs', `${y}-${m}-${day}.log`)
}

function readLog(): string {
  const p = todayLogPath()
  return existsSync(p) ? readFileSync(p, 'utf-8') : ''
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

try {
  // ── 基准：设成实际出事时的配置（用户机器上是 warn）──
  setLogMinLevel('warn')
  check('minLevel 生效为 warn', getLogMinLevel() === 'warn')

  const commonMarker = `diag-bypass-${Date.now()}`

  // ① 普通 info 必须被吞掉 —— 这是现状契约，也是这个 bug 的成因
  logInfo('main', `${commonMarker} ordinary-info`)
  check('minLevel=warn 时 logInfo 不写盘', countOccurrences(readLog(), `${commonMarker} ordinary-info`) === 0)

  // ③ 原有行为不能被误伤
  logWarn('main', `${commonMarker} ordinary-warn`)
  logError('main', `${commonMarker} ordinary-error`)
  const afterOrdinary = readLog()
  check('minLevel=warn 时 logWarn 照写', countOccurrences(afterOrdinary, `${commonMarker} ordinary-warn`) === 1)
  check('minLevel=warn 时 logError 照写', countOccurrences(afterOrdinary, `${commonMarker} ordinary-error`) === 1)

  // ② 本次修复的核心断言
  writeDiagnosticLog('main', `${commonMarker} diagnostic-sample`)
  check(
    'minLevel=warn 时 writeDiagnosticLog 必须落盘',
    countOccurrences(readLog(), `${commonMarker} diagnostic-sample`) === 1
  )

  // ── 换到最严格的 error，逃生舱仍要通 ──
  setLogMinLevel('error')
  writeDiagnosticLog('main', `${commonMarker} diagnostic-at-error`)
  const atError = readLog()
  check(
    'minLevel=error 时 writeDiagnosticLog 仍然落盘',
    countOccurrences(atError, `${commonMarker} diagnostic-at-error`) === 1
  )
  logInfo('main', `${commonMarker} info-at-error`)
  check('minLevel=error 时 logInfo 依旧不写盘', countOccurrences(readLog(), `${commonMarker} info-at-error`) === 0)

  // ── 格式契约：落盘行必须能被人和脚本解析 ──
  // 采样行的解析依赖 `memory role=... pid=... ws=...` 这种固定形状；
  // 这里只验前缀，具体字段由 memory-monitor 自己的断言管。
  const line = readLog().split('\n').find((l) => l.includes(`${commonMarker} diagnostic-sample`))
  check('落盘行存在', typeof line === 'string')
  check('落盘行带本地时间戳前缀', /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]/.test(line ?? ''))
  check('落盘行带 [INFO] 级别', (line ?? '').includes('[INFO]'))
  check('落盘行带 [main] 来源', (line ?? '').includes('[main]'))

  // ── 重复调用不会异常（内存采样是周期性的，这里模拟两次）──
  writeDiagnosticLog('main', `${commonMarker} repeat`)
  writeDiagnosticLog('main', `${commonMarker} repeat`)
  check('重复写了两次都成功', countOccurrences(readLog(), `${commonMarker} repeat`) === 2)

  console.log(`\ndiagnostics-log-bypass: ${checks} checks passed`)
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
