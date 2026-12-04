/**
 * T-539 刀 1：终端后端契约。
 *
 * 为什么要有这一层：终端会话现在**只有** node-pty 一条实现，它跑在 sidecar（Node）里，
 * 于是终端的生死跟 sidecar 绑在一起 —— sidecar 一崩，用户桌面上开着的 tab 全掉。
 * 本轮要做的是「双轨」：旧实现原样保留、默认继续用，把 MiniPty（C#，跑在 worker 里）
 * 作为第二条后端并存，等老大验完再做取舍。
 *
 * 抽层的顺序是刻意的（底座先行）：**只有一条实现时抽象**，行为能证明零变化；
 * 真写 PTY 放到刀 2，出问题可以单独回滚这一刀。
 *
 * 契约里有三处是为「后端可能不在本进程」留的口，别当成多余：
 *
 * 1. `spawn` 是 **async** 的。node-pty 的 `spawn` 是同步的，包一层 `Promise.resolve`
 *    就行；但 MiniPty 跑在 worker 进程里，起会话要过 RPC，天然异步。这里要是写成同步，
 *    刀 2 就得回头改契约和所有调用点。
 * 2. `write` / `resize` / `kill` 是同步签名。RPC 后端的做法是自己入队、内部吞掉失败
 *    （调用方的 `try/catch` 只对进程内错误有意义）。反过来让调用方 await 一遍，
 *    会把「写一个按键」变成异步等待，改掉现有的时序语义。
 * 3. `onData` / `onExit` 注册后返回退订函数，不是 node-pty 的 `IDisposable`。
 *    RPC 后端的退订要发帧，包成函数最省事。
 */

import { spawn } from 'node-pty'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TerminalBackendId = 'node-pty' | 'minipty'

export interface TerminalSpawnOptions {
  /** 可执行文件的绝对路径（调用方已经解析过，这里不再拼 PATH）。 */
  file: string
  args: string[]
  cols: number
  rows: number
  cwd: string
  env: Record<string, string>
  /** 终端能力名。缺省 `xterm-256color`，与抽层前逐字一致。 */
  name?: string
}

export interface TerminalBackendExit {
  exitCode: number
  signal?: number
}

/**
 * 一条活着的终端会话。
 *
 * 契约要求：`kill()` 可以同步抛（node-pty 就会），异步后端的失败必须自己吞掉 ——
 * 调用方只有 `try/catch`，没有 await。
 */
export interface TerminalBackendSession {
  /** 后端自己的进程号。拿不到就是 `undefined`，调用方不许依赖它做判断。 */
  readonly pid?: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(listener: (data: string) => void): () => void
  onExit(listener: (exit: TerminalBackendExit) => void): () => void
}

export interface TerminalBackend {
  readonly id: TerminalBackendId
  spawn(options: TerminalSpawnOptions): Promise<TerminalBackendSession>
}

// ---------------------------------------------------------------------------
// node-pty 后端（旧实现，行为必须与抽层前完全一致）
// ---------------------------------------------------------------------------

function createNodePtyBackend(): TerminalBackend {
  return {
    id: 'node-pty',
    async spawn(options) {
      const pty = spawn(options.file, options.args, {
        name: options.name ?? 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env
      })

      return {
        pid: pty.pid,
        write: (data) => pty.write(data),
        resize: (cols, rows) => pty.resize(cols, rows),
        kill: () => pty.kill(),
        onData: (listener) => {
          const subscription = pty.onData(listener)
          return () => subscription.dispose()
        },
        onExit: (listener) => {
          const subscription = pty.onExit(({ exitCode, signal }) => {
            listener(signal === undefined ? { exitCode } : { exitCode, signal })
          })
          return () => subscription.dispose()
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// MiniPty 后端（刀 2 才实现）
// ---------------------------------------------------------------------------

/**
 * 它是**故意的**空实现，不是占位符忘了写。
 *
 * 刀 1 的验收是「旧行为零变化」，所以这次只把插座装上；插座通了不通电，
 * 比「先写个假的让开关看起来能切」安全 —— 后者会让人以为双轨已经能用。
 */
const miniptyBackend: TerminalBackend = {
  id: 'minipty',
  async spawn() {
    throw new Error('MiniPty backend is not wired yet (T-539 刀 2)')
  }
}

const nodePtyBackend = createNodePtyBackend()

/**
 * 选后端。缺省、未知值一律回落到 node-pty —— 双轨期间「旧的是基准」这条不能破。
 */
export function resolveTerminalBackend(id?: string | null): TerminalBackend {
  return id === 'minipty' ? miniptyBackend : nodePtyBackend
}
