import { randomUUID } from 'crypto'
import {
  initializeSshRepository,
  listConnections,
  getConnectionWithSecrets,
  createConnection,
  updateConnection,
  deleteConnection,
  type SshConnectionMeta,
  type SshConnectionInput,
  type SshConnectionPatch
} from './repository'
import { execSshCommand, type SshExecResult } from './ssh-exec'
import { testSshConnection } from './ssh-test'
import { closeConnection, closeAllSshConnections } from './connection-pool'
import { errorMessage } from './auth'
import { logInfo } from '../lib/logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'

// SSH IPC handlers: connection CRUD + exec + group stubs + misc.
//
// 本仓改造（T-181）：注册机制从「Electron IPC 总线」换成「收集成一张方法表」，
// 与 `ssh-fs-handlers.ts` 同一手法 —— 处理函数体一行没改。理由见那个文件的头注释。
//
// **stub 是如实照抄，不是偷懒**：旧实现这 13 条通道本身也是 stub（分组没实现、
// 交互式终端没实现、导入导出没实现）。这里保持同样的返回值，界面行为就与旧实现一致；
// 若凭空「实现」一遍，反而会和旧实现分叉。

let sshInitialized = false

async function ensureSshInitialized(): Promise<void> {
  if (sshInitialized) return
  sshInitialized = true
  try {
    await initializeSshRepository()
    logInfo('ipc', '[SSH Handlers] Repository initialized')
  } catch (err) {
    console.warn('[SSH Handlers] Repository initialization failed:', err)
    sshInitialized = false
    throw err
  }
}

/**
 * 解析远端工作目录（T-302 裁定 1 + 2）。
 *
 * 优先级：调用方显式 `cwd` → 连接配置的 `defaultDirectory` → 不指定（落远端登录用户 home）。
 *
 * 裁定 2 要求回落时**必须打日志**：静默回落等于把"没配默认目录"这件事藏起来，
 * 用户以为命令在 /data 下跑，实际在 home 里，产物落到哪儿都说不清。
 *
 * 读的是**数据库原始连接**，不走 C# 那份被压缩成六元组的 list（T-299），
 * 所以本函数与 T-299 解耦，T-299 没落地也能用。
 */
async function resolveRemoteCwd(
  connectionId: string,
  explicitCwd: string | undefined
): Promise<string | null> {
  const trimmed = explicitCwd?.trim()
  if (trimmed) return trimmed

  try {
    const connection = await getConnectionWithSecrets(connectionId)
    const fallback = connection?.defaultDirectory?.trim()
    if (fallback) return fallback
  } catch (err) {
    // 读不到连接不该让命令失败 —— 落 home 仍能跑，只是没有默认目录。
    logInfo('ipc', `[SSH] 读取连接默认目录失败（${connectionId}），将回落 home: ${errorMessage(err)}`)
    return null
  }

  logInfo(
    'ipc',
    `[SSH] 连接 ${connectionId} 未配置 defaultDirectory，已回落远端登录用户 home`
  )
  return null
}

/**
 * 给命令加上 `cd` 前缀。`cwd` 为空就原样返回 —— 远端 shell 自己落在 home。
 *
 * 用 `&&` 而不是 `;`：目录写错时**必须失败**，不能让命令在错误目录里静默跑完
 * （§六 明确 `|| true` 不做）。这里和以前 C# 那版唯一的区别是：源目录对了。
 */
function wrapWithCwd(command: string, cwd: string | null): string {
  if (!cwd) return command
  return `cd ${shellQuote(cwd)} && ${command}`
}

/** 单引号包裹，内部单引号转义成 `'\''`。够用且不会有注入面以外的副作用。 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function toMeta(meta: SshConnectionMeta, password?: string | null, passphrase?: string | null): Record<string, unknown> {  // Returns snake_case fields to match SshConnectionRow / rowToConnection in frontend
  return {
    id: meta.id,
    group_id: meta.groupId,
    name: meta.name,
    host: meta.host,
    port: meta.port,
    username: meta.username,
    auth_type: meta.authType,
    private_key_path: meta.privateKeyPath,
    startup_command: meta.startupCommand,
    default_directory: meta.defaultDirectory,
    proxy_jump: null,
    keep_alive_interval: meta.keepAliveInterval,
    sort_order: meta.sortOrder,
    last_connected_at: meta.lastConnectedAt,
    created_at: meta.createdAt,
    updated_at: meta.updatedAt,
    has_password: meta.hasPassword,
    has_passphrase: meta.hasPassphrase,
    password: password ?? null,
    passphrase: passphrase ?? null
  }
}

export function registerSshHandlers(): Record<string, (params: unknown) => Promise<unknown>> {
  const handlers: Record<string, (params: unknown) => Promise<unknown>> = {}

  const registerMessagePackHandler = <TIn, TOut>(
    name: string,
    handler: (args: TIn) => Promise<TOut>
  ): void => {
    handlers[name] = handler as unknown as (params: unknown) => Promise<unknown>
  }

  // ── Connection CRUD ──

  registerMessagePackHandler('ssh:connection:list', async () => {
    await ensureSshInitialized()
    return listConnections().map((meta) => {
      const withSecrets = getConnectionWithSecrets(meta.id)
      return toMeta(meta, withSecrets?.password, withSecrets?.passphrase)
    })
  })

  registerMessagePackHandler('ssh:connection:create', async (args) => {
    await ensureSshInitialized()
    const input = args as SshConnectionInput
    if (!input.id) input.id = randomUUID()
    await createConnection(input)
    const withSecrets = getConnectionWithSecrets(input.id)
    return withSecrets ? toMeta(withSecrets, withSecrets.password, withSecrets.passphrase) : null
  })

  registerMessagePackHandler('ssh:connection:update', async (args) => {
    await ensureSshInitialized()
    const { id, ...patch } = args as { id: string } & SshConnectionPatch
    await updateConnection(id, patch)
    const withSecrets = getConnectionWithSecrets(id)
    return withSecrets ? toMeta(withSecrets, withSecrets.password, withSecrets.passphrase) : null
  })

  registerMessagePackHandler('ssh:connection:delete', async (args) => {
    await ensureSshInitialized()
    const { id } = args as { id: string }
    await deleteConnection(id)
    return { success: true }
  })

  registerMessagePackHandler('ssh:connection:test', async (args) => {
    await ensureSshInitialized()
    const { id } = args as { id: string }
    const result = await testSshConnection(id)
    return result
  })

  // ── Exec ──

  registerMessagePackHandler('ssh:exec', async (args) => {
    await ensureSshInitialized()
    // T-303：`execId` 是 C# 侧（`AgentRuntimeSshToolExecutor.cs:147`）送来的关联键，
    // 前端靠它把流式分块归到具体那次工具调用上。以前这里解构漏了它，
    // 于是 `ssh:exec-output` 永远没人发，常驻终端也就永远不建 tab。
    //
    // T-302：`cwd` 是**远端**目录。C# 不再自己拼 `cd ... &&`，收口到这里 ——
    // 只有这一层能读到连接的 `defaultDirectory`（C# 侧的 list 压缩丢了它）。
    const { connectionId, command, timeoutMs, execId, cwd } = args as {
      connectionId: string
      command: string
      timeoutMs?: number
      execId?: string
      cwd?: string
    }
    if (!connectionId || !command) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr: 'connectionId and command are required',
        error: 'connectionId and command are required'
      } as SshExecResult
    }
    const remoteCwd = await resolveRemoteCwd(connectionId, cwd)
    return await execSshCommand(
      connectionId,
      wrapWithCwd(command, remoteCwd),
      timeoutMs ?? 60_000,
      (chunk) => {
        // 没有 execId 就不发：前端 `terminal-store.ts` 收到无 execId 的事件也会丢弃，
        // 与其发一条没人认领的事件，不如安静跳过，与消费端口径保持一致。
        if (!execId) return
        safeSendMessagePackToAllWindows('ssh:exec-output', {
          execId,
          stream: chunk.stream,
          data: chunk.data
        })
      }
    )
  })

  // ── Connect / Disconnect ──

  registerMessagePackHandler('ssh:connect', async (args) => {
    await ensureSshInitialized()
    const { connectionId } = args as { connectionId: string }
    const result = await testSshConnection(connectionId)
    return result
  })

  registerMessagePackHandler('ssh:disconnect', async (args) => {
    const { connectionId } = args as { connectionId: string }
    closeConnection(connectionId)
    return { success: true }
  })

  // ── Session list (stub — no interactive terminal sessions) ──

  registerMessagePackHandler('ssh:session:list', async () => {
    return []
  })

  // ── Group stubs (groups not implemented — return empty) ──

  registerMessagePackHandler('ssh:group:list', async () => {
    return []
  })

  registerMessagePackHandler('ssh:group:create', async () => {
    return { success: false, error: 'SSH groups not implemented' }
  })

  registerMessagePackHandler('ssh:group:update', async () => {
    return { success: false, error: 'SSH groups not implemented' }
  })

  registerMessagePackHandler('ssh:group:delete', async () => {
    return { success: false, error: 'SSH groups not implemented' }
  })

  // ── Auth stubs ──

  registerMessagePackHandler('ssh:auth:install-public-key', async () => {
    return { success: false, error: 'Public key installation not implemented' }
  })

  // ── Import / Export stubs ──

  registerMessagePackHandler('ssh:export', async () => {
    return { connections: [] }
  })

  registerMessagePackHandler('ssh:import:preview', async () => {
    return { connections: [], groups: [] }
  })

  registerMessagePackHandler('ssh:import:apply', async () => {
    return { success: false, error: 'SSH import not implemented' }
  })

  // ── Terminal session stubs (interactive SSH terminal not implemented) ──

  registerMessagePackHandler('ssh:output:buffer', async () => {
    return { data: '' }
  })

  registerMessagePackHandler('ssh:data', async () => {
    return { success: false, error: 'Interactive SSH terminal not implemented' }
  })

  registerMessagePackHandler('ssh:resize', async () => {
    return { success: false }
  })

  registerMessagePackHandler('ssh:output', async () => {
    return { data: '' }
  })

  registerMessagePackHandler('ssh:status', async () => {
    return { status: 'disconnected' }
  })

  registerMessagePackHandler('ssh:connect:log', async () => {
    return { entries: [] }
  })

  registerMessagePackHandler('ssh:config:changed', async () => {
    return { success: true }
  })

  // ── SFTP upload/transfer stubs ──

  registerMessagePackHandler('ssh:fs:zip-dir', async () => {
    return { success: false, error: 'SSH zip-dir not implemented' }
  })

  registerMessagePackHandler('ssh:fs:download', async () => {
    return { success: false, error: 'SSH download not implemented' }
  })

  registerMessagePackHandler('ssh:fs:upload:start', async () => {
    return { success: false, error: 'SSH upload not implemented' }
  })

  registerMessagePackHandler('ssh:fs:upload:cancel', async () => {
    return { success: true }
  })

  registerMessagePackHandler('ssh:fs:transfer:start', async () => {
    return { success: false, error: 'SSH transfer not implemented' }
  })

  registerMessagePackHandler('ssh:fs:transfer:cancel', async () => {
    return { success: true }
  })

  return handlers
}

export function cleanupSshHandlers(): void {
  closeAllSshConnections()
}
