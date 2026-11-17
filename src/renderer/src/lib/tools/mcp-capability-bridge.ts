/**
 * MCP Capability Bridge — handles reverse-requests from the Worker's
 * use_capability executor for listing and inspecting MCP capabilities.
 *
 * The Worker calls mcp:capability-list to discover what MCP servers/tools
 * are available, and mcp:capability-inspect to get a specific tool's schema.
 * The renderer owns MCP connection state (mcp-store), so these requests
 * must be handled here.
 */

import { useMcpStore } from '@renderer/stores/mcp-store'
import { getRegisteredSkills } from '@renderer/lib/tools/skill-tool'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import type { McpTool } from '@renderer/lib/mcp/types'

interface ServerInfo {
  id: string
  name: string
  status: string
  tools: Array<{ name: string; description: string }>
}

interface SkillInfo {
  name: string
  description: string
}

/**
 * dsh（Cordis）插件里的工具（T-297）。
 *
 * 只带身份不带上 schema —— 清单会被分页、会被反复拉，把几十个工具的 schema 全塞进来
 * 让「看一眼有什么」变贵。要看 schema 走 `action=inspect`，worker 自己问
 * `extension:list-js-tools`。
 */
interface ExtensionToolInfo {
  name: string
  description: string
  extensionId: string
  extensionName: string
}

/**
 * 列扩展工具。
 *
 * 失败回空数组而不是抛：扩展运行时起不来（比如用户装了一个坏插件、或者 sidecar 没拉起来）
 * 不该让整份能力清单跟着失败 —— MCP 和 Skills 还是要能列出来。
 * 静默吞掉的是「扩展这一块」，不是「全部能力」。
 */
async function loadExtensionTools(): Promise<ExtensionToolInfo[]> {
  try {
    const result = await ipcClient.invoke('extension-js:list-tools', {})
    const record =
      result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const tools = Array.isArray(record.tools) ? record.tools : []
    return tools
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item) => ({
        name: String(item.name ?? '').trim(),
        description: String(item.description ?? '').trim(),
        extensionId: String(item.extensionId ?? '').trim(),
        extensionName: String(item.extensionName ?? '').trim()
      }))
      .filter((tool) => tool.name.length > 0 && tool.extensionId.length > 0)
  } catch (error) {
    console.error('[Extensions] 列扩展工具失败:', error)
    return []
  }
}

/**
 * Handle mcp:capability-list — return all MCP servers with their tools
 * and all registered Skills.
 */
export async function handleMcpCapabilityList(): Promise<{
  servers: ServerInfo[]
  skills: SkillInfo[]
  extensions: ExtensionToolInfo[]
}> {
  const store = useMcpStore.getState()

  // Ensure servers are loaded
  if (!store.serversLoaded) {
    await store.loadServers()
  }

  const activeServers = store.getActiveMcps()
  const activeTools = store.getActiveMcpTools()
  const statuses = store.serverStatuses

  const servers: ServerInfo[] = activeServers.map((server) => {
    const tools = (activeTools[server.id] ?? []).map((t: McpTool) => ({
      name: t.name,
      description: t.description ?? t.name
    }))
    return {
      id: server.id,
      name: server.name,
      status: statuses[server.id] ?? 'configured',
      tools
    }
  })

  // Skills
  const skills: SkillInfo[] = getRegisteredSkills().map((s) => ({
    name: s.name,
    description: s.description
  }))

  // dsh（Cordis）插件工具（T-297）
  const extensions = await loadExtensionTools()

  return { servers, skills, extensions }
}

/**
 * Handle mcp:capability-inspect — return the input schema for a specific
 * MCP tool.
 */
export async function handleMcpCapabilityInspect(params: {
  serverId: string
  toolName: string
}): Promise<{ name: string; description: string; inputSchema: Record<string, unknown> } | { error: string }> {
  const store = useMcpStore.getState()
  const activeTools = store.getActiveMcpTools()
  const tools = activeTools[params.serverId]

  if (!tools) {
    return { error: `No tools found for MCP server: ${params.serverId}` }
  }

  const tool = tools.find((t) => t.name === params.toolName)
  if (!tool) {
    return { error: `Tool not found: ${params.toolName} on server ${params.serverId}` }
  }

  return {
    name: tool.name,
    description: tool.description ?? tool.name,
    inputSchema: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} }
  }
}
