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
 *
 * 超标待拆分（2026-11-25，行数以实际为准）：一个文件塞了装载、补丁行、状态分级、服务账本四件事。
 * 拆分方向：`loadPatchRows` 及其行状态整理 → `extension-patch-rows-apply.ts`；
 * `ensureRuntime` 的容器/服务提供段 → `extension-runtime-boot.ts`。本轮只动 webServer 记账，不顺手搬。
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDataPath } from '../lib/data-dir'
import { setExtensionEnabled } from './extension-enablement'
import { shouldLoadExtension } from './extension-market-inventory'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { disposePluginHttpRoutes, pluginHttpRouteCount } from './extension-http'
import { prepareDshHostFor } from './dsh-platform'
import { ensureProfileLinks } from './profile-links'
import { hasClientHalf } from './extension-client-bundle'
import type { FiberLike } from './extension-cordis-loader'
import { manifestTools, readManifest, resolveModule, toInputSchema } from './extension-manifest-loader'
import { createExtensionEntry, removeExtensionEntry } from './extension-loader-entries'
import { installHostBridge } from './extension-entry-host'
import { normalizeEntryId, onToolRegistered, toolsRegisteredByEntries } from './host-tools-attribution'
import type { PatchRowLoadState } from './extension-patch-rows'
import {
  connectionRouteCount,
  mountSharedVendorServices,
  sharedToolsService,
  sharedVendorContext,
  webServerRouteCount
} from './extension-vendor-services'
import type { LlmDirectoryRuntime } from './extension-llm-directory'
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

/** 收割到的一条工具声明（桥也会往里写，所以对外导出 —— T-499 刀 3b）。 */
export interface HarvestedTool extends ExtensionRuntimeTool {
  execute?: (args: Record<string, unknown>, exec: unknown) => unknown
}

/**
 * 扩展的运行快照。状态与缺谁的口径在 `extension-runtime-status.ts`，这里只负责装。
 *
 * 导出是给 `extension-runtime-query.ts` 的读侧用的（读 `.tools` / `.sections` / `.error`）；
 * 写入仍然只发生在本文件。
 */
export interface RuntimeState {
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
  /**
   * T-499 刀 3a：清单里声明为 `cordis` 的工具行（每条带 `name`）。
   * 官方 `tools` 全局一份、反推不出归属，只能按这份声明去注册表认领 —— 见 `harvestDeclaredTools`。
   */
  declaredTools: Record<string, unknown>[]
  /**
   * T-499 刀 3b：这个扩展在官方 Loader 树里的条目（`include:<id>`）。
   *
   * 不给就是「没建过座位」：纯 UI 扩展（不碰 Cordis）与 `disabled` 快照都属于这种。
   */
  entryId?: string
  /**
   * T-511 刀三：这个扩展在树上的**全部**条目（插件本体条目若干 + 一条桥条目）。
   *
   * 释放时要逐个 `remove`：只摘主条目会留下一堆没爹的插件（同一个插件跑两遍）。
   */
  entryIds?: string[]
  /** T-445：清单里声明了浏览器半且产物在。UI-only 插件就靠这一项才不被判「装了没东西」。 */
  clientHalf: boolean
  /** 宿主提供了哪些服务，重判时还要用。 */
  provided: string[]
  /** 实际 import 过的包名，重判时要拼同一套文案。 */
  packages: string[]
  /**
   * T-475：`cordis.patch.yml` 的附加行状态，一行一条（没 patch 时为空）。
   *
   * 与 `error` 分开存：行级失败**不应**把整个插件判死（主行还在干活），但要看得见 ——
   * 以前子包一条不装、一声不响，壁纸库永远是空的，就是这里没账。
   */
  rows: PatchRowLoadState[]
  /** T-491：本扩展在官方 webServer 上实际落了几条活路由（装载前后全局快照相减，见下方赋值处）。 */
  webServerRoutes: number
  /**
   * T-498：本扩展容器里的 `llm`（插件 `registerAdapter` / `registerConfigurableProviders`
   * 都注册在这里）。容器是每扩展一份，所以目录只能按扩展汇总 —— 见
   * `extension-llm-directory.ts` 的头注释。没挂上 vendor 时为 null。
   */
  llm: LlmDirectoryRuntime | null
}

export type { PatchRowLoadState }

/** 唯一的运行时表。读侧在 `extension-runtime-query.ts` 里也拿这份，别各存一份。 */
export const runtimeStates = new Map<string, RuntimeState>()

/**
 * T-442：进程级 vendor 容器 —— `credentials` / `connection` / `subprocess` 的全进程只有一份。
 *
 * 不随扩展开关 dispose：共享服务属于宿主，插件只是借。每扩展一份的代价已经写实过：
 * `connection` 的 Fetch 路由表按扩展分裂（客户端 `/api/*` 只能命中第一个挂上的那个），
 * `subprocess` 每份都往 `process` 上挂一个 exit listener（11 个扩展就 11 条）。
 *
 * T-499 刀 3b 曾把这份共享交给 Loader 树，已撤回（2026-11-26）：树里所有条目共享注册表，
 * 桩服务撞名后后加载的插件（含市场自己）整条废掉 —— 见 `docs/plans/t3-iter-11/requirements/T-499.md`。
 */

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
 * T-499 刀 3a：从官方 `tools` 全局注册表、按清单声明的工具名认领 definition。
 *
 * 只认清单声明（D-003：我们维护自己的账）—— 插件 `tools.register` 的真名要与清单 `name` 一致；
 * 不一致的不在这里猜，是清单写错（日志里能看到声明了却没认领到）。已在 `state.tools` 的不重复写：
 * 桥的 `onTool` 若已收到同一条，以先到的为准。
 *
 * 为什么不是在装载前后做差：插件本体条目在**立树那一刻**就 apply 了（`cordis.yml` 里的行随
 * `mountRootInclude` 进树），`tools.register` 也是那时跑的，按扩展差分恒为 0（T-511 刀三实测）。
 */
function harvestDeclaredTools(state: RuntimeState, declared: readonly Record<string, unknown>[]): void {
  if (declared.length === 0) return
  const service = sharedToolsService()
  if (!service) return
  let definitions: unknown[]
  try {
    definitions = service.definitions()
  } catch {
    return
  }
  const byName = new Map<string, Record<string, unknown>>()
  for (const definition of definitions) {
    const record = definition as Record<string, unknown> | null
    if (record && typeof record.name === 'string') byName.set(record.name, record)
  }
  const harvested: HarvestedTool[] = []
  for (const tool of declared) {
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (!name || state.tools.has(name)) continue
    const definition = byName.get(name)
    if (!definition) continue
    harvested.push({
      name,
      description:
        typeof definition.description === 'string'
          ? definition.description
          : typeof tool.description === 'string'
            ? tool.description
            : name,
      inputSchema: toInputSchema(definition),
      execute:
        typeof definition.execute === 'function'
          ? (definition.execute as HarvestedTool['execute'])
          : undefined
    })
  }
  if (harvested.length > 0) syncTools(state, harvested)
}

/** 把声明里的工具收进 `state.tools`。服务后到时重扮也走这里，只有一份映射逻辑。 */
function syncTools(state: RuntimeState, harvested: readonly HarvestedTool[]): void {
  for (const tool of harvested) {
    if (!tool?.name) continue
    // 两条来源形状不同：桥的 `onTool` 推的是插件**裸定义**（带 `parameters`、无 `inputSchema`），
    // 刀 3a 的 `harvestDeclaredTools` 推的是已归一好的 `HarvestedTool`（带 `inputSchema`）。
    // 有 `inputSchema` 就用它（别用 `toInputSchema(tool)` 把已经转好的 schema 又按 `.parameters` 拍空），
    // 没有才回退到「从裸定义的 `.parameters` 转」—— 两种都不丢。
    const schema = (tool as { inputSchema?: unknown }).inputSchema
    state.tools.set(tool.name, {
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema:
        schema && typeof schema === 'object' && !Array.isArray(schema)
          ? (schema as Record<string, unknown>)
          : toInputSchema(tool as unknown as Record<string, unknown>),
      execute: tool.execute
    })
  }
}

/** 把一条官方工具定义归一成 HarvestedTool（没有 name 返回 null）。 */
function toHarvestedTool(definition: Record<string, unknown>): HarvestedTool | null {
  const name = typeof definition.name === 'string' ? definition.name.trim() : ''
  if (!name) return null
  return {
    name,
    description: typeof definition.description === 'string' ? definition.description : name,
    inputSchema: toInputSchema(definition),
    execute:
      typeof definition.execute === 'function'
        ? (definition.execute as HarvestedTool['execute'])
        : undefined
  }
}

/**
 * T-626-76：按 Loader 条目归属认领工具。
 *
 * 市场插件清单里没有 `tools` 声明（D-003 的声明侧收割收不到）；`tools.register` 的
 * 调用者条目 id 由 `host-tools-attribution` 先记下，这里按 `state.entryIds` 取回。
 */
function harvestOwnedTools(state: RuntimeState): HarvestedTool[] {
  const ids = [...(state.entryIds ?? []), ...(state.entryId ? [state.entryId] : [])]
  const harvested = toolsRegisteredByEntries(ids)
    .map(toHarvestedTool)
    .filter((tool): tool is HarvestedTool => tool !== null)
  if (harvested.length > 0) syncTools(state, harvested)
  return harvested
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
  harvestDeclaredTools(state, state.declaredTools)
  harvestOwnedTools(state)
  const classified = resolveRuntimeStatus({
    failure: null,
    waitingFor: [],
    provided: state.provided,
    loadedPackages: state.packages,
    toolCount: state.tools.size,
    // T-444 / T-491：connection 表 + 插件 http 表 + 官方 webServer 记账，三表相加才算“这插件干了什么”。
    routeCount: pluginHttpRouteCount(state.id) + connectionRouteCount(state.id) + state.webServerRoutes,
    // T-445：浏览器半也要算 —— 否则 UI-only 插件等完依赖还是会被判「装了没东西」。
    clientCount: state.clientHalf ? 1 : 0
  })
  state.status = classified.status
  state.waitingFor = []
  state.error = classified.error
}

/**
 * T-448：把一个扩展的容器与路由全放掉。
 *
 * 三个调用点需要同一份清理：重载（`extension-runtime-query.reload`）、
 * 用户把它关掉（`ensureRuntime` 的硬闸）、退出收尾。以前重载与收尾各写了一遍
 * 逆序 dispose + 清路由，关掉这条新路再抄一遍就是三份。
 */
export async function releaseRuntime(id: string): Promise<void> {
  const state = runtimeStates.get(id)
  if (state) {
    // T-508：座位移掉就是全部 —— 条目的 fiber 会把它带起来的插件、服务、路由一起收。
    // T-511 刀三：一条扩展对应多个条目（本体 + 桥），逐个摘。
    if (state.entryIds && state.entryIds.length > 0) {
      for (const entryId of state.entryIds) removeExtensionEntry(entryId)
    } else if (state.entryId) {
      removeExtensionEntry(state.entryId)
    }
    state.fibers.length = 0
    // T-407：路由表按 id 分桶，释放时一把清掉 —— 旧 handler 闭包指着已 dispose 的容器。
    // T-491：官方 webServer 上的路由由官方 server 随 fiber 撤，账本跟着实例的 register 走。
    disposePluginHttpRoutes(id)
    runtimeStates.delete(id)
  }
}

/**
 * T-448：未启用的扩展不装载，只留一个「它被关掉了」的快照。
 *
 * `error` 故意为 null：这是用户的选择，不是故障。否则 `list-tools` 的 `errors[]`
 * 会被一堆 disable 刷满，真错误（缺服务 / 模块炸了）反而淹在里面 —— T-446 刚治过同一个病。
 */
async function disabledRuntime(id: string): Promise<RuntimeState> {
  const existing = runtimeStates.get(id)
  if (existing?.status === 'disabled') return existing
  await releaseRuntime(id)
  const state: RuntimeState = {
    id,
    name: id,
    dir: extensionDirectory(id),
    tools: new Map(),
    sections: [],
    fibers: [],
    loadedAt: Date.now(),
    error: null,
    status: 'disabled',
    waitingFor: [],
    harvested: [],
    declaredTools: [],
    provided: [],
    packages: [],
    clientHalf: false,
    rows: [],
    webServerRoutes: 0,
    llm: null
  }
  runtimeStates.set(id, state)
  return state
}

/**
 * 起容器并收割。已加载的直接复用 —— `use_capability` 的 list 是高频调用，
 * 每次都重新 import 一遍插件会让「发现能力」变贵。
 */
/**
 * T-702：同一扩展的并发 `ensureRuntime` 共用同一趟装载。
 *
 * 容器装载期间 `state` 已经先登记进 `runtimeStates`（后面的 `await` 才挂 `llm` 等服务），
 * 后到的调用若直接读到这份中间态，就会把它当「已加载且没有 llm」返回 —— `llm-directory`
 * 据此漏掉插件 provider。这里按 id 合并进行中的那一趟，后到的等同一份结果。
 */
const pendingRuntimes = new Map<string, Promise<RuntimeState>>()

export async function ensureRuntime(id: string): Promise<RuntimeState> {
  const pending = pendingRuntimes.get(id)
  if (pending) return pending
  const task: Promise<RuntimeState> = ensureRuntimeInner(id).finally(() => {
    if (pendingRuntimes.get(id) === task) pendingRuntimes.delete(id)
  })
  pendingRuntimes.set(id, task)
  return task
}

async function ensureRuntimeInner(id: string): Promise<RuntimeState> {
  // T-448：启用状态是第一道门，且每次问都重新判（写者是 C# 进程，随时可能在改）。
  // 放在缓存之前：用户刚关掉一个插件时，缓存里可能还挂着它的活容器。
  //
  // T-492：市场装的插件按**市场那两本账**判（dshmarket 自己管安装和启停），
  // 我们自己的账只对自研插件说话，两边互不覆盖。原来这里只认 `extensions.json`，
  // 于是 dsh-boot-suite 在市场里启用着、却被我们按 `enabled:false` 关掉 ——
  // 启动动画的插槽因此一直不出来（老大 11-25 14:39 / 14:45）。
  if (!shouldLoadExtension(id)) return disabledRuntime(id)

  // T-462：市场判「装没装」要 `extensions/node_modules/<name>` 是真实包，而 worker 在
  // Windows 上补不了这条链接（junction 要走 FSCTL，`Directory.CreateSymbolicLink` 报无特权）。
  // 第一问谁就先把能补的补掉 —— `ensureProfileLinks` 自己只扫一次。
  ensureProfileLinks(extensionsRoot())

  const cached = runtimeStates.get(id)
  // T-448：缓存里的 `disabled` 是「上次问的时候它是关的」，不是可复用的装载结果。
  // 用户重新打开它（或多插件互相启用）之后，必须真的重装一遍 —— 留着就永远转不回 ready（实测过的回归）。
  if (cached && cached.status === 'disabled') runtimeStates.delete(id)
  else if (cached) {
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
    declaredTools: [],
    provided: [],
    packages: [],
    clientHalf: false,
    rows: [],
    webServerRoutes: 0,
    llm: null
  }
  runtimeStates.set(id, state)

  // T-412：扩展的 peer 平台包先落到宿主 vendor，否则 `import '@deepseek-ai/dsh-*'`
  // 到运行期才炸。失败不在这里报 —— 让 import 自己炸，错误才指得准是哪个包。
  await prepareDshHostFor(dir)

  let manifest: Record<string, unknown>
  try {
    manifest = readManifest(dir)
    if (typeof manifest.name === 'string' && manifest.name.trim()) {
      state.name = manifest.name.trim()
    }
    // T-445：清单到手就能判浏览器半（同步、不读源码），不分插件形态。
    state.clientHalf = hasClientHalf(dir, manifest)
  } catch (error) {
    state.error = errorMessage(error)
    state.status = 'failed'
    return state
  }

  const cordisTools = manifestTools(manifest).filter((tool) => tool.kind === 'cordis')
  // T-499 刀 3a：把声明存进 state，装载后（或服务后到重判时）拿它去官方 `tools` 注册表认领。
  state.declaredTools = cordisTools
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
    // T-508：扩展成为官方 Loader 树里的一条（`include` 子树）。只有条目才带 `fiber.runtime.Config`，
    // `settings.describe()` 才认得出插件，设置卡才可写（T-507 §6.3 / 探针 E）。
    const entries = pluginEntries.map((entry) => ({
      // Loader 的 `options.name` 只认 `file://` URL，裸绝对路径会被当包名解析。
      spec: pathToFileURL(resolveModule(dir, entry.spec)).href,
      pluginConfig: entry.config
    }))
    installRuntimeHostBridge()
    // 共享容器（Loader 树 + 官方服务组）必须先立起来：条目的 ctx 从它派生。
    await mountSharedVendorServices()
    // T-702 刀三：插件取到实时模型目录后会 `ctx.emit('llm/models-updated')`，
    // 不转发渲染层就永远停在首屏那份兜底目录（与上游 remote 事件同口径）。
    watchPluginLlmEvents()
    // T-511 刀三：这里不再按插件差分算 webServer 路由 —— 树在 `ensureRuntime` 之前就把
    // 插件 apply 完了（实测树立好后官方实例已有 121 条路由，之后差值恒为 0）。
    // 所以 `webServerRoutes` 不再作为「本插件注册了几条」的证据，保留字段只为读侧不炸。
    const routesBefore = webServerRouteCount()
    const created = await createExtensionEntry({ extensionId: id, dir, entries, manifest })
    state.entryId = created.resolveId
    state.entryIds = created.entryIds
    // 插件自建的两张表（我们自己的 http 表、connection 表）仍按插件算；官方 webServer 只报总量。
    const routeCount = pluginHttpRouteCount(id) + connectionRouteCount(id)
    const rowStarted = state.rows.filter((row) => row.status === 'started').length
    const rowFailed = state.rows.filter((row) => row.status === 'failed').length
    if (state.rows.length > 0) {
      process.stderr.write(`[extension] ${id} 补丁行：${state.rows.length} 条（启动 ${rowStarted} / 失败 ${rowFailed}）\n`)
    }
    process.stderr.write(
      `[extension] ${id} 条目${created.state === FIBER_ACTIVE ? ' active' : '未 active'}｜插件自建路由 ${routeCount} 条｜官方 webServer 现有 ${webServerRouteCount()} 条（装载前 ${routesBefore}）\n`
    )
    // T-499 刀 3a：工具归属回到声明侧 —— 官方 `tools` 全局一份，按清单声明的工具名认领。
    harvestDeclaredTools(state, state.declaredTools)
    // T-626-76：市场插件无清单声明，按 tools.register 的调用者条目归属认领。
    const ownedTools = harvestOwnedTools(state)
    if (ownedTools.length > 0) {
      process.stderr.write(
        `[extension] ${id} 归属工具 ${ownedTools.length} 个：${ownedTools.map((tool) => tool.name).join(', ')}\n`
      )
    }
    const classified = resolveRuntimeStatus({
      failure: null,
      waitingFor: state.waitingFor,
      provided: state.provided,
      loadedPackages: state.packages,
      toolCount: state.tools.size,
      routeCount,
      // T-445：UI-only 插件（只有浏览器半）同样算有产出。
      clientCount: state.clientHalf ? 1 : 0,
      // T-511 刀三：条目就是插件本体 —— Loader 说它 active 就是它起来了。
      entryActive: created.state === FIBER_ACTIVE
    })
    state.status = classified.status
    state.error = classified.error
    if (classified.error) {
      process.stderr.write(`[extension] ${id} 不可用: ${classified.error}\n`)
    }
    // 缺谁、为什么，桥已经写进 `state.waitingFor` / `state.error`，这里只把门面状态跟上。
    if (created.state !== FIBER_ACTIVE && state.status === 'ready') state.status = 'waiting'
  } catch (error) {
    state.error = errorMessage(error)
    state.status = 'failed'
    process.stderr.write(`[extension] ${id} 加载失败: ${state.error}\n`)
  }

  return state
}

/** cordis fiber 的「已生效」状态（0 = pending，2 = active，5 = disposed）。 */
const FIBER_ACTIVE = 2

/** 桥只需要装一次（`globalThis` 上的工厂是进程级的）。 */
let bridgeInstalled = false

/** T-702 刀三：根 ctx 上的模型目录变更监听（一次）。 */
let llmEventsWatching = false

function watchPluginLlmEvents(): void {
  if (llmEventsWatching) return
  const root = sharedVendorContext() as
    | { on?: (name: string, listener: (provider?: unknown) => void) => void }
    | null
  if (!root || typeof root.on !== 'function') return
  llmEventsWatching = true
  let timer: ReturnType<typeof setTimeout> | null = null
  const notify = (event: string, provider?: unknown): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      process.stderr.write(
        `[extension] 模型目录变更（${event}${typeof provider === 'string' ? ` ${provider}` : ''}），通知渲染层刷新\n`
      )
      safeSendMessagePackToAllWindows('extension:llm-directory-changed', {
        event,
        provider: typeof provider === 'string' ? provider : undefined
      })
    }, 150)
    timer.unref?.()
  }
  root.on('llm/models-updated', (provider) => notify('llm/models-updated', provider))
  root.on('llm/adapters-updated', (provider) => notify('llm/adapters-updated', provider))
}

/** 把 runtime 这边的依赖交给桥：状态表、工具收割、启停动作、共享服务实例（T-508）。 */
function installRuntimeHostBridge(): void {
  if (bridgeInstalled) return
  bridgeInstalled = true
  // T-626-76：晚到的注册（插件重载 / 嵌套 inject 回调）按条目 id 落进对应扩展账。
  onToolRegistered(({ entryId, definition }) => {
    const tool = toHarvestedTool(definition)
    if (!tool) return
    for (const state of runtimeStates.values()) {
      const ids = [...(state.entryIds ?? []), ...(state.entryId ? [state.entryId] : [])]
        .map(normalizeEntryId)
        .filter((value): value is string => value !== null)
      if (ids.includes(entryId)) syncTools(state, [tool])
    }
  })
  installHostBridge({
    stateOf: (extensionId) => runtimeStates.get(extensionId),
    // 树上的条目可能比 `ensureRuntime` 先跑（Loader 重载自己 / 启动顺序）。
    // 这时按扩展目录现造一条并登记，桥照常装载 —— 状态照实写（`waiting` + 空账），
    // 由 `reevaluate` 在收割后翻成真状态，不在这里假装 `ready`（D-002）。
    ensureState: (extensionId, dir) => {
      const existing = runtimeStates.get(extensionId)
      if (existing) return existing
      const state: RuntimeState = {
        id: extensionId,
        name: extensionId,
        dir,
        tools: new Map(),
        sections: [],
        fibers: [],
        loadedAt: Date.now(),
        error: null,
        status: 'waiting',
        waitingFor: [],
        harvested: [],
        declaredTools: [],
        provided: [],
        packages: [],
        clientHalf: false,
        rows: [],
        webServerRoutes: 0,
        llm: null
      }
      runtimeStates.set(extensionId, state)
      return state
    },
    syncTools,
    // T-423：`fiber` 的真假由运行时状态决定 —— 加载失败的条目自己也不装作挂上了。
    isActive: (extensionId) => runtimeStates.get(extensionId)?.error === null,
    // T-461：市场点「停止/启用」走的是这条（`entry.update`）。
    setEnabled: async (extensionId, enabled) => {
      setExtensionEnabled(extensionId, enabled)
      if (enabled) await ensureRuntime(extensionId)
      else await releaseRuntime(extensionId)
      // 渲染层的 store 是另一本账（侧栏座位、插件中心都读它），
      // 不通知它就会「停用成功但入口还在」—— 老大看到的那一条。
      safeSendMessagePackToAllWindows('extension:state-changed', { extensionId, enabled })
    }
  })
}
