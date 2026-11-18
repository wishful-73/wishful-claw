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

/** Cordis 的 fiber 只需要「能关」；state / inject 用于 T-368 的 pending 识别。 */
interface FiberLike {
  dispose: () => Promise<void> | void
  /** 0 = pending（inject 缺服务，等不到就不动），2 = 已生效（实测值）。 */
  state?: number
  inject?: unknown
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

const FIBER_PENDING = 0

/**
 * T-368：算出「插件声明要、但宿主没提供」的服务名。
 *
 * cordis 在 inject 缺服务时不抛 —— `await ctx.plugin()` 正常返回，fiber 停在 pending，
 * 于是不报错、不出工具、`errors` 也空，外观与「这插件本来就没工具」一模一样。
 *
 * 判据故意收窄成「pending **且** 找得出缺失项」：将来 cordis 添了别的状态值，
 * 这里不会跟着误报；而 inject 写成对象形态（`{fs: null}`，dsh-tool-fs 就是）也认得。
 */
function pendingServices(fiber: unknown, provided: readonly string[]): string[] {
  const target = fiber as { state?: unknown; inject?: unknown } | null | undefined
  if (target?.state !== FIBER_PENDING) return []
  const inject = target.inject
  const names = Array.isArray(inject)
    ? inject.filter((name): name is string => typeof name === 'string')
    : inject && typeof inject === 'object'
      ? Object.keys(inject)
      : []
  return names.filter((name) => !provided.includes(name))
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
  // T-369：记事本「另存为 UTF-8」、PowerShell 5.1 的 Set-Content -Encoding UTF8 都会写 BOM，
  // 而 JSON.parse 不跳 BOM。只跳这一个已知前缀，其余语法错仍要如实报。
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const parsed: unknown = JSON.parse(text)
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
    // 宿主实际提供的服务名。T-368：cordis 的 inject 缺服务时不报错、只停在 pending，
    // 所以错误信息要靠这张表算差集 —— 将来加服务（比如裁定点 2 的带沙箱 fs）
    // 只需在下面 provide 处添一行，报错文案自动跟上，不用维护第二张清单。
    const provided = ['tools', 'sessionProjections', 'systemPrompt']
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
      // T-368：inject 的服务不齐时 cordis 不抛，`await ctx.plugin()` 正常返回，
      // fiber 停在 pending（实测 state === 0，服务齐全时为 2）。
      // 不抢上游的语义（服务可能稍后才到），只把「等不到」如实转述 —— 否则
      // 不报错、不出工具、errors 也空，外观与「这个插件本来就没工具」一模一样。
      const pending = pendingServices(fiber, provided)
      if (pending.length > 0) {
        state.error = `插件 ${spec} 依赖未提供的服务：${pending.join(', ')}（宿主只提供 ${provided.join('/')}）`
        process.stderr.write(`[extension] ${id} 加载失败: ${state.error}\n`)
        return state
      }
      logInfo('main', `[extension] ${id} 载入 ${spec}，累计收割 ${harvested.length} 个工具`)
    }

    // T-368：插件起来了、却一个工具也没注册 —— 同样不该静默算成功。
    // 与上面的 pending 分开报：一个是「缺服务」，一个是「装了但没东西」，用户看到的处置不一样。
    if (harvested.length === 0) {
      state.error = `插件 ${[...loadedModules].join(', ')} 加载成功但没注册任何工具`
      process.stderr.write(`[extension] ${id} 加载失败: ${state.error}\n`)
      return state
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

/**
 * T-380：已经跑起来的 Cordis 扩展数。
 *
 * `runtimes` 里也留着**加载失败**（`error != null`）的条目 —— 那是给面板显示原因的，
 * 它们没挂上 fiber、不持有活物，不该算活跃。
 * 反过来，`error == null` 但 `tools` 为空的（插件加载成了、只是没注册工具）**算**：
 * 容器与它的 fiber 确实在这个进程里跑着，杀进程就是把它卸了。
 */
export function countActiveExtensions(): number {
  let active = 0
  for (const state of runtimes.values()) {
    if (state.error === null) active += 1
  }
  return active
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
