import { toolRegistry } from '../agent/tool-registry'

/**
 * MCP Tool & Resource Bridge —— 只保留名字解析与历史注册项清理。
 *
 * 2026-11-16（T-306）：`registerMcpTools` / `registerMcpResources` 已删除。
 * MCP 工具**不再逐个注册进 toolRegistry**，改由 `use_capability` 代理统一暴露
 * （见 `lib/tools/mcp-tool.ts:9-10`）。此处只剩：
 *   - `parseMcpToolName` / `isMcpTool`：名字编解码，代理侧靠它认工具来源；
 *   - `unregisterMcpTools`：清理**旧版本**遗留的注册项（`mcp-tool.ts:49` 仍在调）。
 *
 * Tool naming:
 *   Tools:     `mcp__{serverId}__{toolName}`
 *   Resources: `mcp__{serverId}__resource__{resourceName}`
 *
 * Execution is owned by the .NET Native Worker (AgentRuntimeMcpExecutor).
 */

const MCP_TOOL_PREFIX = 'mcp__'

/** Track registered MCP tool/resource names for cleanup */
let _registeredMcpNames: string[] = []

/** Parse server ID and original tool name from a prefixed tool name */
export function parseMcpToolName(
  prefixedName: string
): { server: string; tool: string; toolName: string } | null {
  if (!prefixedName.startsWith(MCP_TOOL_PREFIX)) return null
  const rest = prefixedName.slice(MCP_TOOL_PREFIX.length)
  const sepIdx = rest.indexOf('__')
  if (sepIdx === -1) return null
  const serverId = rest.slice(0, sepIdx)
  const tool = rest.slice(sepIdx + 2)
  return { server: serverId, tool, toolName: tool }
}

/** Check if a tool name is an MCP tool */
export function isMcpTool(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX)
}

/** Unregister all previously registered MCP tools and resources */
export function unregisterMcpTools(): void {
  for (const name of _registeredMcpNames) {
    toolRegistry.unregister(name)
  }
  _registeredMcpNames = []
}

/** Check if any MCP tools or resources are currently registered */
export function isMcpToolsRegistered(): boolean {
  return _registeredMcpNames.length > 0
}

/** Get count of currently registered MCP tools and resources */
export function getMcpToolCount(): number {
  return _registeredMcpNames.length
}
