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

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { disposePluginHttpRoutes, pluginHttpRouteCount } from './extension-http'
import { prepareDshHostFor } from './dsh-platform'
import { loadContextClass, pickPluginModule, type ContextLike, type FiberLike } from './extension-cordis-loader'
import { createExec, manifestTools, readManifest, resolveModule, toInputSchema } from './extension-manifest-loader'
import { provideFsService, provideHostServices, provideSkillsService } from './extension-service-stubs'
import { provideVendorHostServices } from './extension-vendor-services'
import {
  pendingServices,
  resolveRuntimeStatus,
  type ExtensionRuntimeStatus
} from './extension-runtime-status'

export type { ExtensionRuntimeStatus }

const EXTENSIONS_DIR = 'extensions'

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

/** 扩展的运行快照。状态与缺谁的口径在 `extension-runtime-status.ts`，这里只负责装。 */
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
  status: ExtensionRuntimeStatus
  /** `waiting` 时缺的服务名。空数组表示不缺。 */
  waitingFor: string[]
  /** 装载时收到的工具声明（闭包存活）。服务后到时重扫它才能把工具补进 `tools`。 */
  harvested: HarvestedTool[]
  /** 宿主提供了哪些服务，重判时还要用。 */
  provided: string[]
  /** 实际 import 过的包名，重判时要拼同一套文案。 */
  packages: string[]
}

const runtimes = new Map<string, RuntimeState>()

/**
 * T-442：进程级 vendor 容器 —— `credentials` / `connection` / `subprocess` 的全进程只有一份。
 *
 * 不随扩展开关 dispose：共享服务属于宿主，插件只是借。每扩展一份的代价已经写实过：
 * `connection` 的 Fetch 路由表按扩展分裂（客户端 `/api/*` 只能命中第一个挂上的那个），
 * `subprocess` 每份都往 `process` 上挂一个 exit listener（11 个扩展就 11 条）。
 */
let sharedVendorContext: ContextLike | null = null

function extensionsRoot(): string {
  return resolveDataPath(EXTENSIONS_DIR)
}

export function extensionDirectory(id: string): string {
  return join(extensionsRoot(), id)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把声明里的工具收进 `state.tools`。服务后到时重扮也走这里，只有一份映射逻辑。 */
function syncTools(state: RuntimeState, harvested: readonly HarvestedTool[]): void {
  for (const tool of harvested) {
    if (!tool?.name) continue
    state.tools.set(tool.name, {
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: toInputSchema(tool as unknown as Record<string, unknown>),
      execute: tool.execute
    })
  }
}

/**
 * T-385：「等依赖」是可恢复的，就不能把首次快照当终身判。
 *
 * 服务由另一个插件提供时，cordis 会把 pending 的 fiber 自己拉起来 —— 工具注册回调也会跑，
 * 但那是写进闭包里的数组，`state.tools` 不会自己多出一行。所以每次问状态先重判一次：
 * 还在等就只刷新 `waitingFor`，等到了就把工具补上、转 `ready`。
 * 不新开轮询 —— 重判挂在 `ensureRuntime` 的缓存分支上，谁问谁触发。
 */
function reevaluate(state: RuntimeState): void {
  if (state.status !== 'waiting') return
  const still: string[] = []
  for (const fiber of state.fibers) still.push(...pendingServices(fiber, state.provided))
  if (still.length > 0) {
    state.waitingFor = [...new Set(still)]
    return
  }
  syncTools(state, state.harvested)
  const classified = resolveRuntimeStatus({
    failure: null,
    waitingFor: [],
    provided: state.provided,
    loadedPackages: state.packages,
    toolCount: state.tools.size
  })
  state.status = classified.status
  state.waitingFor = []
  state.error = classified.error
}

/**
 * 起容器并收割。已加载的直接复用 —— `use_capability` 的 list 是高频调用，
 * 每次都重新 import 一遍插件会让「发现能力」变贵。
 */
export async function ensureRuntime(id: string): Promise<RuntimeState> {
  const cached = runtimes.get(id)
  if (cached) {
    // T-385：缓存不是定论。上一个快照里还在等的服务，可能已经被后装的插件提供了。
    reevaluate(cached)
    return cached
  }

  const dir = extensionDirectory(id)
  const state: RuntimeState = {
    id,
    name: id,
    dir,
    tools: new Map(),
    sections: [],
    fibers: [],
    loadedAt: Date.now(),
    error: null,
    status: 'ready',
    waitingFor: [],
    harvested: [],
    provided: [],
    packages: []
  }
  runtimes.set(id, state)

  // T-412：扩展的 peer 平台包先落到宿主 vendor，否则 `import '@deepseek-ai/dsh-*'`
  // 到运行期才炸。失败不在这里报 —— 让 import 自己炸，错误才指得准是哪个包。
  await prepareDshHostFor(dir)

  let manifest: Record<string, unknown>
  try {
    manifest = readManifest(dir)
    if (typeof manifest.name === 'string' && manifest.name.trim()) {
      state.name = manifest.name.trim()
    }
  } catch (error) {
    state.error = errorMessage(error)
    state.status = 'failed'
    return state
  }

  const cordisTools = manifestTools(manifest).filter((tool) => tool.kind === 'cordis')
  // T-407：市场装的 dsh 插件清单里**没有 `tools`** —— 包只在 package.json 里声明 `main`
  // （install-runner 把它转写成清单的 `entry`）。它的 host 半同样要起容器：
  // 路由、服务、后台定时器全在那里，不起就是 `ctx.webServer` 永远空空，
  // 浏览器半 fetch 自己的路由只能拿到静态兜底（T-407 §一 的实测）。
  const hostEntry = typeof manifest.entry === 'string' ? manifest.entry.trim() : ''
  if (cordisTools.length === 0 && !hostEntry) {
    // 纯 UI / 纯 http 扩展不碰 Cordis，没有容器可起，不是错误。
    return state
  }
  /** 要加载的插件入口：要么是清单声明的 cordis 工具，要么是包自己的 host 半入口。 */
  const pluginEntries: { spec: string; config: unknown }[] = cordisTools.length > 0
    ? cordisTools.map((tool) => {
        const spec =
          typeof tool.package === 'string' && tool.package.trim()
            ? tool.package.trim()
            : hostEntry
        if (!spec) {
          throw new Error(`工具 ${String(tool.name)} 既没有 package 也没有扩展级 entry`)
        }
        return { spec, config: tool.config ?? manifest.config ?? {} }
      })
    : [{ spec: hostEntry, config: manifest.config ?? {} }]

  try {
    const Context = await loadContextClass(dir, resolveModule)
    const ctx = new Context()
    state.fibers.push({
      dispose: () => {
        const disposable = (ctx as { dispose?: () => Promise<void> }).dispose
        return typeof disposable === 'function' ? disposable.call(ctx) : undefined
      }
    })

    const harvested = state.harvested // 与服务后到时的重扮共用同一个数组
    // 宿主实际提供的服务名。`inject` 缺服务时 cordis 不报错、只停在 pending，
    // 所以错误信息要靠这张表算差集 —— 加服务只需在 `extension-service-stubs.ts` 添一行，
    // 报错文案自动跟上，不用维护第二张清单。
    // T-442：vendor 服务（credentials / connection / subprocess）走进程级共享容器。
    if (sharedVendorContext === null) sharedVendorContext = new Context() as unknown as ContextLike

    const provided = provideHostServices(ctx, {
      extensionId: id,
      onTool: (definition) => harvested.push(definition as HarvestedTool),
      onSection: (text) => state.sections.push(text),
      // T-423：`fiber` 的真假由运行时状态决定 —— 加载失败的条目自己也不装作挂上了。
      isActive: (extensionId) => runtimes.get(extensionId)?.error === null
    })
    // T-413：`skills` 要 await 加载 vendor 的 `SkillRegistry`，所以单列在名单之后。
    const skillsMode = await provideSkillsService(ctx)
    provided.push('skills')
    state.provided = [...provided]
    logInfo('main', `[extension] ${id} skills 服务：${
      skillsMode === 'vendor' ? 'vendor SkillRegistry' : '最小桩（vendor 不可用）'
    }`)
    // T-414：`fs` 用 vendor 的 LocalFileSystem（无桩 —— 假的 fs 比没有更坏）。
    const fsMode = await provideFsService(ctx)
    if (fsMode === 'vendor') provided.push('fs')
    state.provided = [...provided]
    process.stderr.write(
      `[extension] ${id} fs 服务：${fsMode === 'vendor' ? 'vendor LocalFileSystem' : '不可用（依赖 fs 的插件会继续等）'}\n`
    )

    // T-439：dsh 自己的 credentials / connection（vendor 官方实现），否则 dsh 市场装来的插件
    // 一水儿停在「依赖未提供的服务：connection」。
    const vendorServices = await provideVendorHostServices(ctx, {
      ...(sharedVendorContext === null ? {} : { sharedContext: sharedVendorContext })
    })
    if (vendorServices.length > 0) provided.push(...vendorServices)
    state.provided = [...provided]
    process.stderr.write(
      `[extension] ${id} vendor 服务：${vendorServices.length > 0 ? vendorServices.join(', ') : '无'}\n`
    )

    // 同一个插件包可能被多条工具声明引用，只加载一次。
    const loadedModules = new Set<string>()
    // T-385：缺服务不再当场认定失败 —— 服务可能稍后由别的插件提供。
    // 先记账，循环走完再统一分级，不然第一个缺依赖的包会把后面的包一起掐掉。
    const waitingFor: string[] = []
    for (const entry of pluginEntries) {
      const spec = entry.spec
      if (loadedModules.has(spec)) continue
      loadedModules.add(spec)

      const modulePath = resolveModule(dir, spec)
      const mod: unknown = await import(pathToFileURL(modulePath).href)
      // T-416：`import()` 回的是 namespace，cordis 只认函数/带 apply 的对象，dsh 插件的
      // `export default class Xxx extends Service` 在 `default` 上 —— 不搬就来
      // `invalid plugin, expect function or object with an "apply" method`。
      const fiber = await ctx.plugin(pickPluginModule(mod), entry.config)
      if (fiber && typeof fiber.dispose === 'function') state.fibers.push(fiber)
      // T-368：inject 的服务不齐时 cordis 不抛，`await ctx.plugin()` 正常返回，
      // fiber 停在 pending（实测 state === 0，服务齐全时为 2）。
      // 不抢上游的语义（服务可能稍后才到），只把「等不到」如实记下来 —— 否则
      // 不报错、不出工具、errors 也空，外观与「这个插件本来就没工具」一模一样。
      //
      // T-385：不再 `return state`（那会让等待中的插件连已经收到的工具都丢掉），
      // 改记进 waitingFor，状态标成 `waiting` + 列出缺谁。
      const pending = pendingServices(fiber, provided)
      if (pending.length > 0) {
        waitingFor.push(...pending)
        process.stderr.write(
          `[extension] ${id} 等待服务：${pending.join(', ')}（${spec}）\n`
        )
        continue
      }
      logInfo('main', `[extension] ${id} 载入 ${spec}，累计收割 ${harvested.length} 个工具`)
    }

    syncTools(state, harvested)
    const routeCount = pluginHttpRouteCount(id)
    if (routeCount > 0) {
      logInfo('main', `[extension] ${id} host 半注册了 ${routeCount} 条路由`)
    }

    // T-368：插件起来了、却一个工具也没注册 —— 同样不该静默算成功。
    // 与 pending 分开报：一个是「缺服务」，一个是「装了但没东西」，用户看到的处置不一样。
    state.packages = [...loadedModules]
    const classified = resolveRuntimeStatus({
      failure: null,
      waitingFor,
      provided,
      loadedPackages: [...loadedModules],
      toolCount: state.tools.size,
      routeCount
    })
    state.status = classified.status
    state.waitingFor = [...new Set(waitingFor)]
    state.error = classified.error
    if (classified.error) {
      process.stderr.write(`[extension] ${id} 不可用: ${classified.error}\n`)
    }
  } catch (error) {
    state.error = errorMessage(error)
    state.status = 'failed'
    process.stderr.write(`[extension] ${id} 加载失败: ${state.error}\n`)
  }

  return state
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
  const state = runtimes.get(id)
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
    disposePluginHttpRoutes(id)
    runtimes.delete(id)
  }
}
