/**
 * dsh（Cordis）插件的**读侧**出口 —— T-444 拆分产物（原 `extension-js-runtime.ts` 350–504 行）。
 *
 * 装载逻辑（读清单 → 起容器 → 收割工具）留在 `extension-js-runtime.ts`；
 * 这里只回答「装成什么样了」「能不能调」「改了怎么重来」「退出怎么收尾」。
 *
 * 拆分的唯一理由是行数门禁（单文件 500 行），职责边界顺带就清楚了：
 * 本文件不 new Context、不 import 插件、不碰 `prepareDshHostFor`，
 * 只读 `runtimeStates` 这个 Map 和 `ensureRuntime` 的缓存结果。
 */

import { resolveDataPath } from '../lib/data-dir'
import { scanExtensionIds } from './extension-directory-scan'
import { disposePluginHttpRoutes } from './extension-http'
import { createExec } from './extension-manifest-loader'
import {
  ensureRuntime,
  runtimeStates,
  type ExtensionRuntimeStatus,
  type ExtensionRuntimeTool
} from './extension-js-runtime'

const EXTENSIONS_DIR = 'extensions'

function extensionsRoot(): string {
  return resolveDataPath(EXTENSIONS_DIR)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 面板/市场需要的快照：是不是能用、不能用是在等谁。`execute` 不出。 */
export async function runtimeStatus(id: string): Promise<{
  id: string
  name: string
  status: ExtensionRuntimeStatus
  waitingFor: string[]
  error: string | null
  toolCount: number
}> {
  const state = await ensureRuntime(id)
  return {
    id: state.id,
    name: state.name,
    status: state.status,
    waitingFor: [...state.waitingFor],
    error: state.error,
    toolCount: state.tools.size
  }
}

/** 只回可序列化的快照，`execute` 不下发（函数过不了 IPC）。 */
export async function listTools(id: string): Promise<ExtensionRuntimeTool[]> {
  const state = await ensureRuntime(id)
  return [...state.tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema
  }))
}

/**
 * 扩展往 `systemPrompt` 里 append 的片段 —— T-367。
 *
 * 与 `listTools` 同构：采集早就有了（`ctx.provide('systemPrompt', { append })`
 * 一直把片段写进 `state.sections`），差的就是这个出口。没这步，
 * 插件说它能改 agent 行为、装了也确实执行了 append，但片段永远进不了请求 ——
 * 既不报错也没产物，比报错难查得多。
 *
 * 不传 id 时聚合全部已装扩展；片段文本原样返回，拼接与去重由消费方负责。
 */
export async function promptSections(
  id?: string
): Promise<{ extensionId: string; extensionName: string; text: string }[]> {
  const ids = id ? [id] : installedExtensionIds()
  const sections: { extensionId: string; extensionName: string; text: string }[] = []
  for (const extensionId of ids) {
    const state = await ensureRuntime(extensionId)
    for (const text of state.sections) {
      if (text.trim()) sections.push({ extensionId, extensionName: state.name, text })
    }
  }
  return sections
}

export async function callTool(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  cwd?: string
): Promise<{ success: boolean; result?: unknown; error?: string }> {
  const state = await ensureRuntime(id)
  if (state.error) return { success: false, error: state.error }
  const tool = state.tools.get(toolName)
  if (!tool) {
    return { success: false, error: `扩展 ${id} 没有工具 ${toolName}` }
  }
  if (typeof tool.execute !== 'function') {
    return { success: false, error: `工具 ${toolName} 没有 execute` }
  }
  try {
    const result = await tool.execute(args, createExec(cwd))
    return { success: true, result }
  } catch (error) {
    return { success: false, error: errorMessage(error) }
  }
}

/**
 * 重载一个扩展：关掉旧容器、清掉模块缓存再起。
 *
 * 不 `delete require.cache` 那套 —— ESM 的模块表没法清。所以这里只换容器，
 * 插件模块本身仍是首次 import 的那一份。用户要改的是**扩展自己的代码**时，
 * 改完重载能生效（扩展入口多是本地文件，配合 `?t=` 查询串才真正重读）；
 * 改的是 npm 包里的代码，则必须重装扩展。这个边界写进 T-297 的验收说明。
 */
export async function reload(id: string): Promise<ExtensionRuntimeTool[]> {
  const state = runtimeStates.get(id)
  if (state) {
    for (const fiber of state.fibers.reverse()) {
      try {
        await fiber.dispose()
      } catch {
        // 关不掉就记着，别让一次重载失败拖垮整个 sidecar。
      }
    }
    // T-407：路由表按 id 分桶，重载时一把清掉 —— 旧 handler 闭包指着已 dispose 的容器。
    disposePluginHttpRoutes(id)
    runtimeStates.delete(id)
  }
  return listTools(id)
}

export function runtimeError(id: string): string | null {
  return runtimeStates.get(id)?.error ?? null
}

/**
 * T-380：已经跑起来的 Cordis 扩展数。
 *
 * `runtimeStates` 里也留着**加载失败**（`error != null`）的条目 —— 那是给面板显示原因的，
 * 它们没挂上 fiber、不持有活物，不该算活跃。
 * 反过来，`error == null` 但 `tools` 为空的（插件加载成了、只是没注册工具）**算**：
 * 容器与它的 fiber 确实在这个进程里跑着，杀进程就是把它卸了。
 */
export function countActiveExtensions(): number {
  let active = 0
  for (const state of runtimeStates.values()) {
    if (state.error === null) active += 1
  }
  return active
}

/** 已装载扩展的显示名（未装载则回 id）。 */
export function runtimeName(id: string): string {
  return runtimeStates.get(id)?.name ?? id
}

/**
 * T-446：这个名字看起来是不是扩展。
 *
 * 只排掉三类铁定不是扩展的：空名、`.` 开头的（`.dsh-market` 是市场自己的数据目录）、
 * `node_modules`（装插件时落的依赖目录）。其余交给下面那步 —— 有没有 `extension.json`。
 */
export function isExtensionDirectoryName(name: string): boolean {
  if (name === '' || name.startsWith('.')) return false
  if (name === 'node_modules') return false
  return true
}

/**
 * 枚举已安装的扩展 id。
 *
 * T-446：口径从「是不是目录」收窄成「是不是扩展」—— 名字筛 + 要求有 `extension.json`，
 * 具体规则在 `extension-directory-scan.ts`（不碰 data-dir，所以能单测）。
 */
export function installedExtensionIds(root: string = extensionsRoot()): string[] {
  return scanExtensionIds(root)
}

/** sidecar 退出时统一收尾。 */
export async function disposeAllExtensions(): Promise<void> {
  for (const [id, state] of runtimeStates) {
    for (const fiber of state.fibers.reverse()) {
      try {
        await fiber.dispose()
      } catch {
        // 同上：退出路径上不再制造二次异常。
      }
    }
    disposePluginHttpRoutes(id)
    runtimeStates.delete(id)
  }
}
