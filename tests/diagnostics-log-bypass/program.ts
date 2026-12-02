/*
 * 日志级别必须管住**每一条**落盘路径（回归）。
 *
 * 文件名是历史遗留（T-557 之前它叫「诊断日志必须绕过 logLevel 过滤」），
 * 现在钉的是**反过来**的契约。
 *
 * ## 两次都是同一种失效
 *
 *   - S-247：`memory-monitor` 用 `logInfo` 落采样，用户把 `logLevel` 调成 `warn`
 *     后连续 4 小时零采样。当时的药方是给采样开一个「绕过过滤的逃生舱」。
 *   - T-557：逃生舱 + T-381 的「壳自身日志永不过滤」一起，让设置页写了「仅错误」
 *     却仍然落盘成片 `[INFO]`（2026-12-02 装机实测 4.3 KB 全是 INFO）—— 用户
 *     看到的是「这个设置没用」。
 *
 * 2026-12-02 定了口径：**设置写什么就只写什么**。采样照常采集（在内存里），
 * 只是不再违背用户意愿落盘。
 *
 * 这里钉三条：
 *
 *   ① `logInfo` 在 minLevel 之上时不写（现状契约）；
 *   ② `writeDiagnosticLog` **同样**受过滤 —— 不再开小灶；
 *   ③ `logError` / `logWarn` 仍然照写（修复不能误伤原有行为）。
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

  const commonMarker = `diag-level-${Date.now()}`

  // ① 普通 info 必须被吞掉
  logInfo('main', `${commonMarker} ordinary-info`)
  check('minLevel=warn 时 logInfo 不写盘', countOccurrences(readLog(), `${commonMarker} ordinary-info`) === 0)

  // ③ 原有行为不能被误伤
  logWarn('main', `${commonMarker} ordinary-warn`)
  logError('main', `${commonMarker} ordinary-error`)
  const afterOrdinary = readLog()
  check('minLevel=warn 时 logWarn 照写', countOccurrences(afterOrdinary, `${commonMarker} ordinary-warn`) === 1)
  check('minLevel=warn 时 logError 照写', countOccurrences(afterOrdinary, `${commonMarker} ordinary-error`) === 1)

  // ② 采样不再开小灶
  writeDiagnosticLog('main', `${commonMarker} diagnostic-at-warn`)
  check(
    'minLevel=warn 时 writeDiagnosticLog 不写盘',
    countOccurrences(readLog(), `${commonMarker} diagnostic-at-warn`) === 0
  )

  // ── 最严格的 error：错误照写，info 类全不写 ──
  setLogMinLevel('error')
  writeDiagnosticLog('main', `${commonMarker} diagnostic-at-error`)
  logInfo('main', `${commonMarker} info-at-error`)
  const atError = readLog()
  check(
    'minLevel=error 时 writeDiagnosticLog 不写盘',
    countOccurrences(atError, `${commonMarker} diagnostic-at-error`) === 0
  )
  check('minLevel=error 时 logInfo 依旧不写盘', countOccurrences(atError, `${commonMarker} info-at-error`) === 0)
  logError('main', `${commonMarker} error-at-error`)
  check('minLevel=error 时 logError 照写', countOccurrences(readLog(), `${commonMarker} error-at-error`) === 1)

  // ── 调回 info：采样恢复落盘（证明是「受控」而不是「禁用」）──
  setLogMinLevel('info')
  writeDiagnosticLog('main', `${commonMarker} diagnostic-sample`)
  check(
    'minLevel=info 时 writeDiagnosticLog 落盘',
    countOccurrences(readLog(), `${commonMarker} diagnostic-sample`) === 1
  )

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
