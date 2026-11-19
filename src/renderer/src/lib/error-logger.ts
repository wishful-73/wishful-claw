/**
 * Renderer-side error logger.
 *
 * Captures all unhandled errors and promise rejections in the renderer process
 * and forwards them to the main process via IPC, which writes them to log files.
 *
 * Also patches console.error to forward error-level console output.
 */

let installed = false

/**
 * `console.*` 的参数压成一行文本。
 *
 * 抽出来是为了让 warn / error / debug 三条转发用同一套规则 ——
 * 三处各写一遍的时候，`Error` 实例的处理方式曾经不一致（带不带 stack）。
 */
function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) return arg.message + (arg.stack ? '\n' + arg.stack : '')
      if (typeof arg === 'string') return arg
      try {
        return JSON.stringify(arg)
      } catch {
        return String(arg)
      }
    })
    .join(' ')
}

export function installRendererErrorLogger(): void {
  if (installed) return
  installed = true

  // Capture uncaught errors
  window.addEventListener('error', (event) => {
    const stack = event.error instanceof Error ? event.error.stack : undefined
    void writeLog('error', event.message || 'Uncaught error', stack, {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno
    })
  })

  // Capture unhandled promise rejections
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    const message = reason instanceof Error ? reason.message : String(reason)
    const stack = reason instanceof Error ? reason.stack : undefined
    void writeLog('error', 'Unhandled Promise Rejection: ' + message, stack)
  })

  // Patch console.warn to also write to log file
  const originalConsoleWarn = console.warn
  console.warn = (...args: unknown[]): void => {
    originalConsoleWarn.apply(console, args)
    const message = formatArgs(args)
    if (message.trim()) {
      void writeLog('warn', message)
    }
  }

  // Patch console.error to also write to log file
  const originalConsoleError = console.error
  console.error = (...args: unknown[]): void => {
    // Call original first
    originalConsoleError.apply(console, args)

    // Forward to log file (fire and forget)
    const message = formatArgs(args)

    if (message.trim()) {
      void writeLog('error', message)
    }
  }

  // 诊断采样通道（T-381）：探针走 `console.debug`，落不落盘由壳侧 `logLevel` 决定
  // ——默认 `info` 会把它滤掉，排查时在设置→日志 调到「全部（调试）」即可。
  //
  // 不在这里做节流：抖动探针要的是「抖了几次」的完整序列，丢一条就少一次证据。
  // 壳侧过滤本身就是第一道门，IPC 成本由调用方负责（探针必须低频或只在窗口期开）。
  const originalConsoleDebug = console.debug
  console.debug = (...args: unknown[]): void => {
    originalConsoleDebug.apply(console, args)
    const message = formatArgs(args)
    if (message.trim()) {
      void writeLog('debug', message)
    }
  }
}

export async function writeLog(
  level: string,
  message: string,
  stack?: string,
  extra?: Record<string, unknown>
): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = (window as any).api
    if (api?.log) {
      await api.log({ level, message, stack, extra })
    }
  } catch {
    // Logging must never throw
  }
}
