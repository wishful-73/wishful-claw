/**
 * MCP 运行时 —— sidecar 侧的方法表（T-178）。
 *
 * ## 为什么在 sidecar 而不是壳里
 *
 * 旧实现的 MCP 运行时是 Electron **主进程**里的 `McpManager`（`mcp-manager.ts` +
 * `mcp-client.ts`，共 548 行，基于官方 `@modelcontextprotocol/sdk`）。本仓没有
 * Electron 主进程，唯一能承载「长连接 + 子进程管理」的宿主进程就是 sidecar。
 *
 * 换 Rust 重写一遍没有任何收益：三种传输（stdio / sse / streamable-http）、
 * 分页拉取能力清单、Streamable HTTP → SSE 自动回退，官方 Node SDK 全都现成，
 * 而那 548 行代码可以一行不改地搬过来。**这不是"选择"，是唯一划算的路。**
 *
 * ## 边界：配置层不在这里
 *
 * `mcp:list` / `add` / `update` / `remove` 四条仍走**壳本地**（`src/tauri/src/mcp.rs`），
 * 理由不是偷懒 —— 那是 T-076 的教训：MCP 面板列服务器不能依赖 sidecar 存活，
 * 否则「没开过渠道」的用户打开设置页会看到"一个 server 都没配"。
 *
 * 所以配置文件的**写入权威是壳**，本文件只读它（`{dataDir}/mcp-servers.json`，
 * 路径与 `mcp.rs` 的 `CONFIG_FILE_NAME` 必须一致）。读的是同一份文件，不存在
 * 双写窗口；壳写完之后这里下一次连接就读到新值。
 *
 * ## 懒连接（与旧实现的一处刻意差异）
 *
 * 旧实现里用户自己配的 server 必须手动点「连接」；内置的 codegraph server 则由
 * 主进程启动时自动连。本仓没有"启动时"这个概念 —— sidecar 是按需拉起的
 * （`sidecar.ensure`）。若照抄"只连内置"，agent 第一次调 `mcp__*` 工具时
 * server 一定还没连上，报「not connected」。
 *
 * 所以 `call-tool` / `read-resource` / `get-prompt` 三条在目标 server 未连接时
 * **先尝试连一次**（仅当它在配置里且 `enabled`）。代价是一次额外握手，收益是
 * 「配好就能用，不用先点一下」。连接失败如实回错，不伪装成功。
 */

import { readFileSync } from 'node:fs'
import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { McpManager } from './mcp-manager'
import type { McpPrompt, McpResource, McpServerConfig, McpServerStatus, McpTool } from './mcp-types'

/** 与 `src/tauri/src/mcp.rs` 的 `CONFIG_FILE_NAME` 必须一致。 */
const CONFIG_FILE_NAME = 'mcp-servers.json'

const manager = new McpManager()

/**
 * 读配置。**每次现读**，不缓存 —— 用户在设置页改完命令/URL 后点连接，
 * 必须拿到新值；缓存一份反而要处理失效。
 */
function readServers(): McpServerConfig[] {
  const file = resolveDataPath(CONFIG_FILE_NAME)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // 文件不存在 = 一个 server 都没配，正常情况，不刷日志。
    return []
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is McpServerConfig => {
      return !!item && typeof item === 'object' && typeof (item as McpServerConfig).id === 'string'
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 文件坏了要说清楚是"配置读不出来"，不能装作没有配置 ——
    // 后者会让用户以为自己的 server 被删了。
    process.stderr.write(`[mcp] 配置解析失败 ${file}: ${message}\n`)
    return []
  }
}

function findServer(id: string): McpServerConfig | undefined {
  return readServers().find((s) => s.id === id)
}

/**
 * 从 handler 参数里取 server id。
 *
 * 渲染层这 8 条是**裸字符串**调用（`ipcClient.invoke(IPC.MCP_CONNECT, id)`），
 * 而反向链路（worker 的 `mcp__*` 工具）传的是对象 `{ serverId, … }`。
 * 两种都要吃 —— 这是「同一个方法被两个入口调」的必然结果。
 */
function readServerId(params: unknown): string {
  if (typeof params === 'string') return params.trim()
  if (params && typeof params === 'object') {
    const record = params as Record<string, unknown>
    for (const key of ['serverId', 'id', 'server']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return ''
}

function readString(params: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = params[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 目标 server 未连接时先连一次，返回它的配置。
 *
 * 不回 `undefined` 让调用方自己判断：那样三处调用点会各写一遍"先判状态、
 * 再找配置、再连、再判结果"，漂移只是时间问题。
 */
async function requireConnected(id: string): Promise<McpServerConfig> {
  const config = findServer(id)
  if (!config) {
    throw new Error(`MCP server ${id} 不在配置里（${CONFIG_FILE_NAME}）`)
  }
  if (manager.isConnected(id)) return config
  if (config.enabled === false) {
    throw new Error(`MCP server ${config.name} 已被禁用`)
  }
  logInfo('main', `[MCP] 懒连接 ${config.name} (${id})`)
  await manager.connectServer(config)
  return config
}

function serverInfo(config: McpServerConfig): {
  config: McpServerConfig
  status: McpServerStatus
  tools: McpTool[]
  resources: McpResource[]
  prompts: McpPrompt[]
  error?: string
} {
  const info = manager.getServerInfo(config.id)
  return {
    // 旧实现这里只回 `{ id }` 最小配置（它靠调用方自己去查完整配置）。
    // 本仓配置就在手边，回全量 —— 渲染层读的是 `info.config.id`，多余字段无害。
    config,
    status: info?.status ?? 'disconnected',
    tools: info?.tools ?? [],
    resources: info?.resources ?? [],
    prompts: info?.prompts ?? [],
    error: info?.error
  }
}

/**
 * sidecar 方法表。键用斜杠（`mcp/connect`），与 `plugin/start` 同一风格 ——
 * 壳侧负责把 `mcp:connect` 换成 `mcp/connect`（`channel.rs` 对渠道通道就是这么做的）。
 */
export const mcpHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  'mcp/connect': async (params) => {
    const id = readServerId(params)
    if (!id) return { success: false, error: '缺 server id' }
    const config = findServer(id)
    if (!config) return { success: false, error: `Server not found: ${id}` }
    try {
      await manager.connectServer(config)
      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  },

  'mcp/disconnect': async (params) => {
    const id = readServerId(params)
    if (!id) return { success: false, error: '缺 server id' }
    await manager.disconnectServer(id)
    return { success: true }
  },

  'mcp/status': async (params) => manager.getStatus(readServerId(params)),

  'mcp/server-info': async (params) => {
    const id = readServerId(params)
    if (!id) return { status: 'disconnected' }
    const config = findServer(id)
    if (!config) return { status: 'disconnected' }
    return serverInfo(config)
  },

  'mcp/all-servers-info': async () => readServers().map((config) => serverInfo(config)),

  'mcp/list-tools': async (params) => manager.getTools(readServerId(params)),
  'mcp/list-resources': async (params) => manager.getResources(readServerId(params)),
  'mcp/list-prompts': async (params) => manager.getPrompts(readServerId(params)),

  'mcp/call-tool': async (params) => {
    const record = asRecord(params)
    const serverId = readServerId(params)
    const toolName = readString(record, 'toolName', 'tool', 'name')
    if (!serverId) return { success: false, error: '缺 serverId' }
    if (!toolName) return { success: false, error: '缺 toolName' }
    try {
      const config = await requireConnected(serverId)
      const args = asRecord(record.arguments ?? record.args)
      const result = await manager.callTool(serverId, toolName, args)
      logInfo('main', `[MCP] ${config.name} 调用工具 ${toolName} 成功`)
      return { success: true, result }
    } catch (error) {
      const message = errorMessage(error)
      process.stderr.write(`[mcp] 调用工具失败 ${serverId}/${toolName}: ${message}\n`)
      return { success: false, error: message }
    }
  },

  'mcp/read-resource': async (params) => {
    const record = asRecord(params)
    const serverId = readServerId(params)
    if (!serverId) return { success: false, error: '缺 serverId' }
    try {
      await requireConnected(serverId)
      const uri = readString(record, 'uri')
      const resourceName = readString(record, 'resourceName')
      // 旧实现支持只给 resourceName：从已缓存的资源清单里反查 uri。
      const resolvedUri = uri || manager.getResources(serverId).find((r) => r.name === resourceName)?.uri
      if (!resolvedUri) {
        return {
          success: false,
          error: resourceName
            ? `MCP resource "${resourceName}" not found on server ${serverId}`
            : 'MCP resource uri is required'
        }
      }
      const result = await manager.readResource(serverId, resolvedUri)
      return { success: true, result }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  },

  'mcp/get-prompt': async (params) => {
    const record = asRecord(params)
    const serverId = readServerId(params)
    const promptName = readString(record, 'promptName', 'name')
    if (!serverId) return { success: false, error: '缺 serverId' }
    if (!promptName) return { success: false, error: '缺 promptName' }
    try {
      await requireConnected(serverId)
      const rawArgs = asRecord(record.arguments ?? record.args)
      // 旧实现签名是 `Record<string, string>`；非字符串值直接 stringify，
      // 让 server 自己报参数错误，别在这里悄悄丢字段。
      const args: Record<string, string> = {}
      for (const [key, value] of Object.entries(rawArgs)) {
        if (value === undefined || value === null) continue
        args[key] = typeof value === 'string' ? value : String(value)
      }
      const result = await manager.getPrompt(serverId, promptName, args)
      return { success: true, result }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  },

  'mcp/refresh-capabilities': async (params) => {
    const id = readServerId(params)
    if (!id) return { success: false, error: '缺 server id' }
    if (!manager.isConnected(id)) {
      // 没连接就没什么可刷新的。回 success:false 而不是静默 true ——
      // 界面上的「刷新」按钮点下去必须有反馈。
      return { success: false, error: `MCP server ${id} 未连接` }
    }
    try {
      await manager.refreshCapabilities(id)
      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  }
}

/** 应用退出时由 sidecar 自己调（stdin 关闭前）。 */
export async function shutdownMcp(): Promise<void> {
  await manager.disconnectAll().catch(() => undefined)
}

/**
 * T-380：仍然活着的 MCP 连接数（口径见 `McpManager.countActive`）。
 *
 * 只给 sidecar 的空闲回收判据用 —— 那个判据只有注入真实计数才成立。
 */
export function countActiveMcpServers(): number {
  return manager.countActive()
}
