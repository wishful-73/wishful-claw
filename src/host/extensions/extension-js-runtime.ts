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
import { logInfo } from '../lib/logger'
import { isExtensionEnabled, setExtensionEnabled } from './extension-enablement'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { disposePluginHttpRoutes, pluginHttpRouteCount } from './extension-http'
import { prepareDshHostFor } from './dsh-platform'
import { ensureProfileLinks } from './profile-links'
import { hasClientHalf } from './extension-client-bundle'
import { loadContextClass, pickPluginModule, type ContextLike, type FiberLike } from './extension-cordis-loader'
import { manifestTools, readManifest, resolveModule, toInputSchema } from './extension-manifest-loader'
import type { PatchRowLoadState } from './extension-patch-rows'
import { loadPatchRows } from './extension-patch-loader'
import { provideFsService, provideHostServices, provideSkillsService } from './extension-service-stubs'
import { provideVendorHostServices, connectionRouteCount, webServerRouteCount } from './extension-vendor-services'
import { provideHostLlm } from './host-llm-mount'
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
    for (const fiber of state.fibers.reverse()) {
      try {
        await fiber.dispose()
      } catch {
        // 关不掉就记着，别让一次释放失败拖垮整个 sidecar。
      }
    }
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
    provided: [],
    packages: [],
    clientHalf: false,
    rows: [],
    webServerRoutes: 0
  }
  runtimeStates.set(id, state)
  return state
}

/**
 * 起容器并收割。已加载的直接复用 —— `use_capability` 的 list 是高频调用，
 * 每次都重新 import 一遍插件会让「发现能力」变贵。
 */
export async function ensureRuntime(id: string): Promise<RuntimeState> {
  // T-448：启用状态是第一道门，且每次问都重新判（写者是 C# 进程，随时可能在改）。
  // 放在缓存之前：用户刚关掉一个插件时，缓存里可能还挂着它的活容器。
  if (!isExtensionEnabled(id)) return disabledRuntime(id)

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
    provided: [],
    packages: [],
    clientHalf: false,
    rows: [],
    webServerRoutes: 0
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
      isActive: (extensionId) => runtimeStates.get(extensionId)?.error === null,
      // T-461：市场点「停止/启用」走的是这条（`entry.update`）。
      // 落盘 + 真释放/真装载 + 广播给渲染层，三件缺一件就会「界面说停了、实际还在跑」。
      setEnabled: async (extensionId, enabled) => {
        setExtensionEnabled(extensionId, enabled)
        if (enabled) await ensureRuntime(extensionId)
        else await releaseRuntime(extensionId)
        // 渲染层的 store 是另一本账（侧栏座位、插件中心都读它），
        // 不通知它就会「停用成功但入口还在」—— 老大看到的那一条。
        safeSendMessagePackToAllWindows('extension:state-changed', { extensionId, enabled })
      }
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
      ...(sharedVendorContext === null ? {} : { sharedContext: sharedVendorContext }),
      // T-444：有了扩展 id，才能在 connection 上按扩展记账（判定 routeCount 用）。
      extensionId: id
    })
    if (vendorServices.length > 0) provided.push(...vendorServices)
    state.provided = [...provided]
    process.stderr.write(
      `[extension] ${id} vendor 服务：${vendorServices.length > 0 ? vendorServices.join(', ') : '无'}\n`
    )

    // T-468：`llm` + `agentDefaultModel`。插件按 dsh 的契约读模型列表 / 调模型
    // （`ctx.get('llm').listProviders()`、`prepareCall(...).stream(...)`），宿主这边把它
    // 桥到自己的 provider 面 —— 详见 `host-llm-service.ts` 的头注释。
    const llmMode = await provideHostLlm(ctx)
    if (llmMode === 'vendor') provided.push('llm', 'agentDefaultModel')
    state.provided = [...provided]
    process.stderr.write(
      `[extension] ${id} llm 服务：${llmMode === 'vendor' ? 'vendor LlmRuntime + 宿主 adapter' : '不可用'}\n`
    )

    // 同一个插件包可能被多条工具声明引用，只加载一次。
    // T-491：官方 webServer 是全局一张表；插件取的是官方 Service 实例（`ctx.get()`），
    // 所以按 id 现查永远是 0 —— 靠装载前后快照相减，路真活着数才真对。
    const webServerBefore = webServerRouteCount()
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

    // T-475 刀 2：主行装完后装 `cordis.patch.yml` 的附加行。
    // 这一步以前**完全不存在** —— 子包一条不装、也不报错，壁纸引擎的 `/inventory`、
    // `/media`、字体集、头像全在 8 个子包行里，所以壁纸库永远是空的（T-475 §二）。
    // 行级失败不牵连主行：只进 `state.rows`，主行的工具与路由照旧可用。
    state.rows = await loadPatchRows({
      extDir: dir,
      manifest,
      extensionId: id,
      ctx,
      provided,
      loadedModules,
      fibers: state.fibers,
      mainWaiting: waitingFor.length > 0
    })
    state.webServerRoutes = Math.max(0, webServerRouteCount() - webServerBefore)
    const rowStarted = state.rows.filter((row) => row.status === 'started').length
    const rowFailed = state.rows.filter((row) => row.status === 'failed').length
    if (state.rows.length > 0) {
      process.stderr.write(
        `[extension] ${id} 补丁行：${state.rows.length} 条（启动 ${rowStarted} / 失败 ${rowFailed}）\n`
      )
    }

    syncTools(state, harvested)
    // T-444 / T-491：同上，三表相加。“零路由”那句告警以前把 webServer 上的注册数掉了。
    const routeCount =
      pluginHttpRouteCount(id) + connectionRouteCount(id) + state.webServerRoutes
    if (routeCount > 0) {
      // T-452：同 `fs 服务` / `vendor 服务` 走 stderr，正式包（logLevel=error）里也看得见。
      process.stderr.write(`[extension] ${id} host 半注册了 ${routeCount} 条路由\n`)
    } else {
      // T-452：零路由同样要出声。以前这里一声不咕，与「插件本来就没路由」长得一模一样，
      // 而它就是「市场目录永远空」的直接前兆。
      process.stderr.write(`[extension] ${id} host 半一条路由也没注册\n`)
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
      routeCount,
      // T-445：UI-only 插件（只有浏览器半）同样算有产出。
      clientCount: state.clientHalf ? 1 : 0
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

/**
 * 读侧出口（状态快照 / 调用 / 重载 / 枚举 / 收尾）在 `extension-runtime-query.ts` ——
 * 行数门禁拆分，那边只读这里的状态，不装任何东西。
 */
