// Logs go to ~/.wishful-claw/logs/. The minimum level is driven by the
// unified settings store (settings/general.json → state.logLevel); error
// entries are the filtering floor and are always written.
import { join } from 'path'
import { resolveDataPath } from './data-dir'
import * as fs from 'fs'
import {
  DEFAULT_LOG_LEVEL,
  isValidLogLevel,
  normalizeLogLevel,
  type LogLevel
} from '../../shared/logging'

export type { LogLevel }

// ─── Types ───

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 3,
  warn: 2,
  info: 1,
  debug: 0
}

/**
 * Minimum level that gets written to disk. Initialized from the env override
 * (dev escape hatch); the persisted settings value is applied at startup and
 * on every settings write. Default: error (exceptions only).
 */
function resolveInitialMinLevel(): LogLevel {
  const override = process.env['WISHFUL_CLAW_LOG_LEVEL']
  if (isValidLogLevel(override)) return override
  return DEFAULT_LOG_LEVEL
}

let minLevel: LogLevel = resolveInitialMinLevel()

export function getLogMinLevel(): LogLevel {
  return minLevel
}

/** True when WISHFUL_CLAW_LOG_LEVEL pins the level for this session. */
export function hasEnvLogLevelOverride(): boolean {
  return isValidLogLevel(process.env['WISHFUL_CLAW_LOG_LEVEL'])
}

/** Apply a new minimum level (invalid values fall back to the default). */
export function setLogMinLevel(level: unknown): LogLevel {
  minLevel = normalizeLogLevel(level)
  return minLevel
}

export interface LogEntry {
  timestamp: string
  level: LogLevel
  source: 'main' | 'renderer' | 'worker' | 'ipc'
  message: string
  stack?: string
  extra?: Record<string, unknown>
}

// ─── Log file management ───

let logDir: string = ''

function getLogDir(): string {
  if (!logDir) {
    logDir = resolveDataPath('logs')
  }
  return logDir
}

function getLogFilePath(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return join(getLogDir(), `${y}-${m}-${d}.log`)
}

function ensureLogDir(): void {
  const dir = getLogDir()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

// ─── Write ───

/**
 * 日志行时间戳：本地时区，`2026-12-02 14:14:33.123`（T-556）。
 *
 * 原来是 `toISOString()` 的 UTC 尾巴带 `Z`：看日志要心算 8 小时，还跟壳侧
 * （`log.rs` 本地时间）同一行里两种写法。现在两边一种写法。
 */
function localStamp(date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  )
}

function formatEntry(entry: LogEntry): string {
  const parts: string[] = [
    `[${entry.timestamp}]`,
    `[${entry.level.toUpperCase()}]`,
    `[${entry.source}]`,
    entry.message
  ]
  if (entry.stack) {
    parts.push('\n' + entry.stack)
  }
  if (entry.extra && Object.keys(entry.extra).length > 0) {
    try {
      parts.push('\n  extra: ' + JSON.stringify(entry.extra, null, 2))
    } catch {
      parts.push('\n  extra: [unserializable]')
    }
  }
  return parts.join(' ') + '\n'
}

function writeLog(entry: LogEntry): void {
  if (LEVEL_PRIORITY[entry.level] < LEVEL_PRIORITY[minLevel]) return
  try {
    ensureLogDir()
    const text = formatEntry(entry)
    fs.appendFileSync(getLogFilePath(), text, 'utf-8')
  } catch {
    // Last resort: if even logging fails, swallow silently
  }
}

/**
 * 诊断采样（内存时间序列这类低频遥测）。
 *
 * ## T-557：不再绕过 `minLevel`
 *
 * 原先它是「故意绕过过滤的逃生舱」：S-247 时 `memory-monitor` 用 `logInfo` 落采样，
 * 用户把 `logLevel` 设成 `warn` 后连续 4 小时零采样，而界面一切正常。当时的药方是
 * 「采样不受级别约束」。
 *
 * 后果是另一个方向的失效：设置页写「仅错误」，日志里仍然成片 `[INFO]` —— 用户看到
 * 的是「这个设置没用」。2026-12-02 老大定了口径：**设置写什么就只写什么**。
 *
 * 采样本身照常采集（在内存里），只是不再违背用户意愿落盘；要回看就先把级别调到
 * `info`。真要留一份不可关闭的现场，该写在崩溃取证（`crash/`）那种独立目录里，
 * 不是塞回用户已经调过的日志文件。
 */
export function writeDiagnosticLog(
  source: LogEntry['source'],
  message: string,
  options?: { extra?: Record<string, unknown> }
): void {
  writeLog({
    timestamp: localStamp(),
    level: 'info',
    source,
    message,
    extra: options?.extra
  })
}

// ─── Public API ───

export function logError(
  source: LogEntry['source'],
  message: string,
  options?: { stack?: string; extra?: Record<string, unknown> }
): void {
  writeLog({
    timestamp: localStamp(),
    level: 'error',
    source,
    message,
    stack: options?.stack,
    extra: options?.extra
  })
}

export function logWarn(
  source: LogEntry['source'],
  message: string,
  options?: { stack?: string; extra?: Record<string, unknown> }
): void {
  writeLog({
    timestamp: localStamp(),
    level: 'warn',
    source,
    message,
    stack: options?.stack,
    extra: options?.extra
  })
}

export function logInfo(
  source: LogEntry['source'],
  message: string,
  options?: { extra?: Record<string, unknown> }
): void {
  writeLog({
    timestamp: localStamp(),
    level: 'info',
    source,
    message,
    extra: options?.extra
  })
}

/**
 * Extract a stack trace from an unknown error value.
 */
export function extractStack(err: unknown): string | undefined {
  if (err instanceof Error) {
    return err.stack || err.message
  }
  if (typeof err === 'string') {
    return err
  }
  if (err && typeof err === 'object' && 'stack' in err) {
    return String((err as { stack: unknown }).stack)
  }
  return undefined
}

export function extractMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

