import { withSshConnection } from './connection-pool'
import { errorMessage } from './auth'

// SSH command execution.
// Depends on connection-pool for long-lived connection reuse.
// Test connection is in ssh-test.ts (one-shot, no pool, no retry).

export interface SshExecResult {
  success: boolean
  exitCode: number
  stdout: string
  stderr: string
  error?: string | null
  timing?: {
    totalMs: number
    spawnMs: number
    timedOut: boolean
    engine: string
  }
}

const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024 // 1MB

/**
 * Execute a non-interactive command on a remote SSH server.
 * Reuses a persistent connection from the pool.
 *
 * @param connectionId  Saved SSH connection ID
 * @param command       Shell command to execute
 * @param timeoutMs     Execution timeout (default 60s)
 * @param onOutput      Optional callback for real-time output chunks
 *                      (used by Agent terminal旁观 mode)
 */
export async function execSshCommand(
  connectionId: string,
  command: string,
  timeoutMs = 60_000,
  onOutput?: (chunk: { stream: 'stdout' | 'stderr'; data: string }) => void
): Promise<SshExecResult> {
  const startedAt = Date.now()
  try {
    return await withSshConnection(connectionId, (client) => {
      return new Promise<SshExecResult>((resolve, reject) => {
        client.exec(command, (err, stream) => {
          if (err) return reject(err)
          let stdout = ''
          let stderr = ''
          let outputBytes = 0
          let timedOut = false
          // T-303 §4.5-2：流式与最终结果**共用**这一个预算。以前 `append` 超限直接
          // return，但 `onOutput` 照推不误 —— 终端会继续刷，而最终结果早就截断了，
          // 看起来「还在跑」，实际拿到的是残片，比直接停更误导。
          let truncated = false
          const timer = setTimeout(() => {
            timedOut = true
            try { stream.close() } catch { /* ignore */ }
          }, timeoutMs)
          const append = (target: 'out' | 'err', data: Buffer): void => {
            if (outputBytes >= MAX_EXEC_OUTPUT_BYTES) {
              truncated = true
              return
            }
            const text = data.toString('utf-8')
            outputBytes += data.length
            if (target === 'out') stdout += text
            else stderr += text
          }

          stream.on('data', (data: Buffer) => {
            const before = outputBytes
            append('out', data)
            // 超出预算后不再推流：与最终结果同一口径。
            if (outputBytes === before && truncated) return
            onOutput?.({ stream: 'stdout', data: data.toString('utf-8') })
          })

          stream.stderr.on('data', (data: Buffer) => {
            const before = outputBytes
            append('err', data)
            if (outputBytes === before && truncated) return
            onOutput?.({ stream: 'stderr', data: data.toString('utf-8') })
          })

          stream.on('close', (code: number | null) => {
            clearTimeout(timer)
            // 超限时给出和流式停止一致的明确提示，用户不会以为命令还在输出。
            const truncationNotice = truncated
              ? `\n[输出超过 ${MAX_EXEC_OUTPUT_BYTES} 字节上限，已截断]`
              : ''
            resolve({
              success: !timedOut,
              exitCode: timedOut ? 124 : (code ?? 0),
              stdout: stdout + (truncated ? truncationNotice : ''),
              stderr,
              error: timedOut ? `Command timed out after ${timeoutMs}ms` : undefined,
              timing: {
                totalMs: Date.now() - startedAt,
                spawnMs: 0,
                timedOut,
                engine: 'ssh2'
              }
            })
          })
          stream.on('error', (streamErr: Error) => {
            clearTimeout(timer)
            reject(streamErr)
          })
        })
      })
    })
  } catch (err) {
    const message = errorMessage(err)
    return {
      success: false,
      exitCode: 1,
      stdout: '',
      stderr: message,
      error: message,
      timing: { totalMs: Date.now() - startedAt, spawnMs: 0, timedOut: false, engine: 'ssh2' }
    }
  }
}
