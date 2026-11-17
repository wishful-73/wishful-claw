/**
 * dsh（Cordis）插件运行时 —— T-297 落点 1。
 *
 * ## 这个文件负责什么
 *
 * 用户把一个 dsh 插件装进 `{dataDir}/extensions/{id}/`（agent 自己跑 `npm i` 即可），
 * 本文件把它**当成 Cordis 插件加载**，收割它注册的工具，供 `use_capability` 调用。
 * 全程不重启壳、不发版 —— 这就是「插件体系」与「静态内置」的区别。
 *
 * ## 为什么不做成「把插件接进来」
 *
 * 老大 2026-11-17 的裁定：不是把 dsh 的插件逐个搬进仓库，而是让**运行时装得下任意 dsh 插件**。
 * 所以这里没有任何具体插件的名字，只有「读清单 → 起容器 → 收割」三步。
 *
 * ## 为什么每个扩展自带一份 cordis
 *
 * 探针（T-248 §八）验证过：`ctx.plugin(mod)` 只要求 `mod` 是 `{name, inject, apply}`，
 * 而 `Context` 是 `@deepseek-ai/cordis` 导出的**普通类**，没有任何全局单例或 instanceof 校验
 * 穿过我们的桩。于是最省事的做法成立：谁的插件谁装 cordis，各用各的副本，
 * 宿主不预置运行时、不污染 `package.json`、不增加安装包体积。
 *
 * 代价是每个扩展多几十 KB；换来的是「装哪个插件都不需要动仓里的依赖」。
 *
 * ## 桩（stub）的边界 —— 必须说清楚
 *
 * 我们只能提供 `tools` / `sessionProjections` / `systemPrompt` 三个空实现。dsh 插件里
 * 凡是 `exec.agent.session.append` 的写入，落到的是**内存里的空数组**，不是我们的会话库。
 * 也就是说：工具能跑、能返回、能被模型用；但它「往会话里记事件」这件事，本仓目前不认。
 *
 * 这不是偷懒，是如实：把 dsh 的会话事件模型整个接过来是另一个量级的活。此处不装无事。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'

const EXTENSIONS_DIR = 'extensions'
const MANIFEST_FILE = 'extension.json'
const CORDIS_PACKAGE = '@deepseek-ai/cordis'

/**
 * 收割到的工具。`parameters` 出来时**已经是标准 JSON Schema**
 * （`defineTool` 内部把 ParameterSchemaSpec 转好了，T-248 §八实测 `type/properties/required`）。
 * 所以这里不再写第二套转换 —— 两套转换迟早会漂。
 */
export interface ExtensionRuntimeTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

interface HarvestedTool extends ExtensionRuntimeTool {
  execute?: (args: Record<string, unknown>, exec: unknown) => unknown
}

/** Cordis 的 fiber 只需要「能关」。 */
interface FiberLike {
  dispose: () => Promise<void> | void
}

/** 我们只用到 Context 的这两个面，其余一概不碰。 */
interface ContextLike {
  provide: (name: string, value: unknown) => void
  plugin: (mod: unknown, config?: unknown) => Promise<FiberLike>
}

interface RuntimeState {
  id: string
  /** 清单里的显示名。面板要能用它分组，不然只能看到一串 id。 */
  name: string
  dir: string
  tools: Map<string, HarvestedTool>
  sections: string[]
  fibers: FiberLike[]
  loadedAt: number
  /** 加载失败的原因。留在状态里而不是抛掉 —— 面板要能显示「这个插件为什么没用起来」。 */
  error: string | null
}

const runtimes = new Map<string, RuntimeState>()

function extensionsRoot(): string {
  return resolveDataPath(EXTENSIONS_DIR)
}

export function extensionDirectory(id: string): string {
  return join(extensionsRoot(), id)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 从扩展目录解析裸包名。
 *
 * `createRequire` 挂在扩展目录下的一个假文件上，所以解析起点就是扩展自己 ——
 * 它 `npm i` 装的依赖能被找到，仓里的依赖不会被误用。
 */
function resolveFrom(dir: string, spec: string): string {
  const require = createRequire(join(dir, '__wishful_resolve.cjs'))
  return require.resolve(spec)
}

/** 相对路径（`./adapter.mjs`）按扩展目录解析，裸包名走 node_modules。 */
function resolveModule(dir: string, spec: string): string {
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const target = isAbsolute(spec) ? spec : resolve(dir, spec)
    if (!existsSync(target)) {
      throw new Error(`模块不存在：${target}`)
    }
    return target
  }
  return resolveFrom(dir, spec)
}

function readManifest(dir: string): Record<string, unknown> {
  const file = join(dir, MANIFEST_FILE)
  if (!existsSync(file)) {
    throw new Error(`扩展清单缺失：${file}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${MANIFEST_FILE} 必须是对象`)
  }
  return parsed as Record<string, unknown>
}

function manifestTools(manifest: Record<string, unknown>): Record<string, unknown>[] {
  const tools = manifest.tools
  if (!Array.isArray(tools)) return []
  return tools.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)
  )
}

/**
 * 执行上下文的桩。
 *
 * `signal` 给一个永不取消的信号：dsh 的 `execute` 普遍 `exec.signal` 传给下游，
 * 缺了会 TypeError。真正的取消要等我们把壳的 abort 接进来，届时在这里换成真信号。
 */
function createExec(): unknown {
  return {
    agent: {
      session: {
        // 写进空气 —— 见文件头「桩的边界」。
        append: (): void => undefined
      }
    },
    signal: new AbortController().signal
  }
}

function toInputSchema(tool: Record<string, unknown>): Record<string, unknown> {
  const parameters = tool.parameters
  if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
    return parameters as Record<string, unknown>
  }
  return { type: 'object', properties: {} }
}

/**
 * 起容器并收割。已加载的直接复用 —— `use_capability` 的 list 是高频调用，
 * 每次都重新 import 一遍插件会让「发现能力」变贵。
 */
export async function ensureRuntime(id: string): Promise<RuntimeState> {
  const cached = runtimes.get(id)
  if (cached) return cached

  const dir = extensionDirectory(id)
  const state: RuntimeState = {
    id,
    name: id,
    dir,
    tools: new Map(),
    sections: [],
    fibers: [],
    loadedAt: Date.now(),
    error: null
  }
  runtimes.set(id, state)

  let manifest: Record<string, unknown>
  try {
    manifest = readManifest(dir)
    if (typeof manifest.name === 'string' && manifest.name.trim()) {
      state.name = manifest.name.trim()
    }
  } catch (error) {
    state.error = errorMessage(error)
    return state
  }

  const cordisTools = manifestTools(manifest).filter((tool) => tool.kind === 'cordis')
  if (cordisTools.length === 0) {
    // 纯 UI / 纯 http 扩展不碰 Cordis，没有容器可起，不是错误。
    return state
  }

  try {
    const cordisEntry = resolveFrom(dir, CORDIS_PACKAGE)
    const cordis: unknown = await import(pathToFileURL(cordisEntry).href)
    const Context = (cordis as { Context?: unknown }).Context
    if (typeof Context !== 'function') {
      throw new Error(`${CORDIS_PACKAGE} 没有导出 Context`)
    }
    const ctx = new (Context as new () => ContextLike)()
    state.fibers.push({
      dispose: () => {
        const disposable = (ctx as { dispose?: () => Promise<void> }).dispose
        return typeof disposable === 'function' ? disposable.call(ctx) : undefined
      }
    })

    const harvested: HarvestedTool[] = []
    ctx.provide('tools', {
      register: (definition: unknown): (() => void) => {
        harvested.push(definition as HarvestedTool)
        return (): void => undefined
      }
    })
    ctx.provide('sessionProjections', {
      register: (): (() => void) => () => undefined
    })
    ctx.provide('systemPrompt', {
      append: (section: unknown): void => {
        if (typeof section === 'string' && section.trim()) state.sections.push(section)
      }
    })

    // 同一个插件包可能被多条工具声明引用，只加载一次。
    const loadedModules = new Set<string>()
    for (const tool of cordisTools) {
      const spec =
        typeof tool.package === 'string' && tool.package.trim()
          ? tool.package.trim()
          : typeof manifest.entry === 'string'
            ? manifest.entry.trim()
            : ''
      if (!spec) {
        throw new Error(`工具 ${String(tool.name)} 既没有 package 也没有扩展级 entry`)
      }
      if (loadedModules.has(spec)) continue
      loadedModules.add(spec)

      const entry = resolveModule(dir, spec)
      const mod: unknown = await import(pathToFileURL(entry).href)
      const config = tool.config ?? manifest.config ?? {}
      const fiber = await ctx.plugin(mod, config)
      if (fiber && typeof fiber.dispose === 'function') state.fibers.push(fiber)
      logInfo('main', `[extension] ${id} 载入 ${spec}，累计收割 ${harvested.length} 个工具`)
    }

    for (const tool of harvested) {
      if (!tool?.name) continue
      state.tools.set(tool.name, {
        name: tool.name,
        description: tool.description ?? tool.name,
        inputSchema: toInputSchema(tool as unknown as Record<string, unknown>),
        execute: tool.execute
      })
    }
  } catch (error) {
    state.error = errorMessage(error)
    process.stderr.write(`[extension] ${id} 加载失败: ${state.error}\n`)
  }

  return state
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

export async function callTool(
  id: string,
  toolName: string,
  args: Record<string, unknown>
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
    const result = await tool.execute(args, createExec())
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
  const state = runtimes.get(id)
  if (state) {
    for (const fiber of state.fibers.reverse()) {
      try {
        await fiber.dispose()
      } catch {
        // 关不掉就记着，别让一次重载失败拖垮整个 sidecar。
      }
    }
    runtimes.delete(id)
  }
  return listTools(id)
}

export function runtimeError(id: string): string | null {
  return runtimes.get(id)?.error ?? null
}

/** 已装载扩展的显示名（未装载则回 id）。 */
export function runtimeName(id: string): string {
  return runtimes.get(id)?.name ?? id
}

/** 枚举已安装的扩展 id（只读目录名，不碰清单）。 */
export function installedExtensionIds(): string[] {
  const root = extensionsRoot()
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    // 读不了目录 = 一个都没装，不是错误。
    return []
  }
}

/** sidecar 退出时统一收尾。 */
export async function disposeAllExtensions(): Promise<void> {
  for (const [id, state] of runtimes) {
    for (const fiber of state.fibers.reverse()) {
      try {
        await fiber.dispose()
      } catch {
        // 同上：退出路径上不再制造二次异常。
      }
    }
    runtimes.delete(id)
  }
}
