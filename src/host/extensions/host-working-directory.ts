/**
 * T-626-75：宿主提供 `workingDirectory` 服务（dsh 官方服务名）。
 *
 * ## 为什么得有
 *
 * `dsh-cheso-design` 的服务端入口 `inject = ['tools', 'workingDirectory', 'credentials']`
 * （`lib/index.js:964`）。cordis 的 inject 缺一项不报错，只让 fiber 停在 pending ——
 * 日志里就是 `条目 include:cheso 状态=0`，8 个 `cheso_*` 工具一个也不注册。
 * 插件真正用它的地方只有一处：`ensure(agent, signal)`（`lib/index.js:580`），
 * 把用户提交的相对附件路径解析成绝对路径。
 *
 * ## 契约（对照 `deepseek-harness/packages/session/working-directory/src/index.ts`）
 *
 * 官方服务依赖 `fs` / `sessionProjections`，且 session 事件模型本仓不认；
 * 这里按插件**实际读取面**实现 `get` / `set` / `ensure`（与 `sessionProjections` 同属
 * 「手写镜像」，见 `vendor-service-catalog.ts`）：
 *
 * - `get(session)` —— 读 `session.header.cwd`，缺省回落到宿主进程 cwd；
 * - `ensure(agent, signal)` —— 确认当前目录存在；不在了退回回落目录并写回 header；
 *   两处都没有按官方错误码 `WORKING_DIRECTORY_UNAVAILABLE` 抛错；
 * - `set(agent, path, signal)` —— 空路径 `WORKING_DIRECTORY_INVALID`、
 *   不存在 `WORKING_DIRECTORY_NOT_FOUND`，成功写回 `session.header.cwd`。
 *
 * 不实现 `serialize` / 投影 / `working-directory/access` waterfall：没有 dsh 会话事件模型，
 * 写了也是空转；插件侧不读它们。
 */

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export type WorkingDirectoryErrorCode =
  | 'WORKING_DIRECTORY_UNAVAILABLE'
  | 'WORKING_DIRECTORY_INVALID'
  | 'WORKING_DIRECTORY_NOT_FOUND'

export class WorkingDirectoryError extends Error {
  readonly code: WorkingDirectoryErrorCode

  constructor(message: string, code: WorkingDirectoryErrorCode) {
    super(message)
    this.name = 'WorkingDirectoryError'
    this.code = code
  }
}

interface SessionLike {
  header?: { cwd?: unknown }
}

interface AgentLike {
  session?: SessionLike
}

function sessionCwd(session: unknown): string | null {
  const header = (session as SessionLike | undefined)?.header
  return typeof header?.cwd === 'string' && header.cwd.trim() ? header.cwd : null
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

export interface HostWorkingDirectoryService {
  get: (session: unknown) => string
  ensure: (agent: unknown, signal?: AbortSignal) => Promise<string>
  set: (agent: unknown, path: string, signal?: AbortSignal) => Promise<string>
}

export function createHostWorkingDirectory(defaultDirectory: string = process.cwd()): HostWorkingDirectoryService {
  const fallback = defaultDirectory
  return {
    get(session: unknown): string {
      return sessionCwd(session) ?? fallback
    },

    async ensure(agent: unknown, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted()
      const session = (agent as AgentLike | undefined)?.session
      const current = sessionCwd(session) ?? fallback
      if (await isDirectory(current)) return current
      if (fallback !== current && (await isDirectory(fallback))) {
        if (session?.header && typeof session.header === 'object') session.header.cwd = fallback
        return fallback
      }
      throw new WorkingDirectoryError(
        `working-directory: directory does not exist: ${JSON.stringify(current)}; fallback ${JSON.stringify(fallback)} is unavailable too`,
        'WORKING_DIRECTORY_UNAVAILABLE'
      )
    },

    async set(agent: unknown, path: string, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted()
      if (typeof path !== 'string' || path.length === 0) {
        throw new WorkingDirectoryError('working-directory: path must not be empty', 'WORKING_DIRECTORY_INVALID')
      }
      const session = (agent as AgentLike | undefined)?.session
      const current = sessionCwd(session) ?? fallback
      const target = resolve(current, path)
      if (!(await isDirectory(target))) {
        throw new WorkingDirectoryError(
          `working-directory: directory does not exist: ${JSON.stringify(path)}`,
          'WORKING_DIRECTORY_NOT_FOUND'
        )
      }
      if (session?.header && typeof session.header === 'object') session.header.cwd = target
      return target
    }
  }
}
