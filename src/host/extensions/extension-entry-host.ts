/**
 * T-499 刀 3b：桥里的装载逻辑（「一条扩展 = 一个 Loader 条目」之后的宿主面）。
 *
 * ## 这一层从哪来
 *
 * 以前 `ensureRuntime` 自己 `new Context()`，然后在那个私有容器里 provide 服务、
 * `ctx.plugin()` 插件、跑补丁行。现在容器换成了官方 Loader 树里的条目 ctx，
 * 装载顺序与语义完全不变，只是**上下文从我们造变成了条目给的**。
 *
 * 所以这里的代码是原来 `ensureRuntime` 中段的搬家，不是重写 —— 顺序、注释、判定口径
 * 都保持一致，免得同一个坑在两条路上各踩一遍。
 *
 * ## 为什么由 runtime 注入依赖
 *
 * `runtimeStates` / `syncTools` / 启停动作都在 `extension-js-runtime.ts` 里。直接 import
 * 会形成模块环（runtime → entry-host → runtime）。环在 ESM 里能跑，但「初始化顺序」这种
 * 东西不该靠运气 —— 由 runtime 在启动时把这三样传进来，环就断在函数调用上。
 */

import { pickPluginModule, type ContextLike } from './extension-cordis-loader'
import { loadPatchRows } from './extension-patch-loader'
import { provideHostServices, setGlobalHostServiceHooks } from './extension-service-stubs'
import { pendingServices } from './extension-runtime-status'
import { registerHostBridgeFactory, type HostBridgeConfig } from './extension-host-bridge'
import type { HarvestedTool, RuntimeState } from './extension-js-runtime'

/**
 * 条目 ctx 从共享容器**继承**得到的服务名（T-499 刀 3a 装在共享容器上）。
 *
 * 这些不是我们 provide 的，但对插件来说确实可用；不算进 `provided` 的话，
 * 归档状态会把「依赖齐全的插件」误判成「在等 connection」（T-368 的差集算法读的就是它）。
 */
const INHERITED_SERVICES = [
  'credentials',
  'connection',
  'subprocess',
  'webServer',
  'settings',
  'configEditor',
  'profileContext'
] as const

export interface HostBridgeDeps {
  stateOf: (extensionId: string) => RuntimeState | undefined
  /**
   * 兜底：树上的条目比 `ensureRuntime` 先跑时，按扩展目录现造一条运行时状态并登记。
   *
   * 这不是「假装加载成功」—— 状态照实写（空工具、空路由、`status: 'waiting'` 之后由
   * `reevaluate` 说话）。以前这里直接抛「桥来晚了」，代价是**市场自己在重载时被卸掉**：
   * Loader 重载条目 → 桥 apply → 运行时表里没有它 → 抛错 → 整个插件没起来，
   * 用户看到的是「插件市场已停止运行」（2026-11-26 实机）。
   */
  ensureState: (extensionId: string, dir: string) => RuntimeState
  syncTools: (state: RuntimeState, harvested: readonly HarvestedTool[]) => void
  isActive: (extensionId: string) => boolean
  setEnabled: (extensionId: string, enabled: boolean) => Promise<void>
}

/** 把工厂挂到 `globalThis`，桥模块被 Loader import 之后就能转交进来。 */
export function installHostBridge(deps: HostBridgeDeps): void {
  // T-510 刀二：全局一份的 `loader` 需要「谁在跑、怎么启停」这两个动作。
  // 登记在这里而不是 `ensureShared`：`installRuntimeHostBridge()` 先于
  // `mountSharedVendorServices()` 调用（`extension-js-runtime.ts:359`），
  // 服务创建时这两个引用已在手。
  setGlobalHostServiceHooks({ isActive: deps.isActive, setEnabled: deps.setEnabled })
  registerHostBridgeFactory(async (rawCtx, rawConfig) => {
    const ctx = rawCtx as ContextLike & { get?: (name: string) => unknown }
    const config = rawConfig as HostBridgeConfig
    // 树上的条目可能比 `ensureRuntime` 先跑（Loader 重载 / 启动顺序），此时兜底造一条，
    // 而不是抛「桥来晚了」把插件（包括市场自己）整条废掉。
    const state = deps.stateOf(config.extensionId) ?? deps.ensureState(config.extensionId, config.dir)

    try {
      const harvested = state.harvested
      const provided = provideHostServices(ctx, {
        extensionId: config.extensionId,
        onTool: (definition) => harvested.push(definition as HarvestedTool),
        onSection: (text) => state.sections.push(text),
        // T-423：`fiber` 的真假由运行时状态决定 —— 加载失败的条目自己也不装作挂上了。
        isActive: deps.isActive,
        // T-461：市场点「停止/启用」走的是这条（`entry.update`）。
        setEnabled: deps.setEnabled
      })
      // 继承来的那些同样「可用」，只是不是我们 provide 的。
      for (const name of INHERITED_SERVICES) {
        if (!provided.includes(name) && ctx.get?.(name) !== undefined) provided.push(name)
      }

      // T-509 刀二：`skills` / `fs` / `llm` 只在共享容器挂一次（顺序见 `ensureShared`），
      // 条目 ctx 是它的子 ctx，`ctx.get()` 直接继承 —— 这里不再由条目挂一份、也不再补复本。
      // 挂不上就如实缺着，由状态里的「等待服务」报出来，不在这里假装有。
      const inherited = {
        skills: ctx.get?.('skills') !== undefined,
        fs: ctx.get?.('fs') !== undefined,
        llm: ctx.get?.('llm') !== undefined
      }
      if (inherited.skills) provided.push('skills')
      if (inherited.fs) provided.push('fs')
      if (inherited.llm) {
        provided.push('llm', 'agentDefaultModel')
        state.llm = readLlmDirectoryRuntime(ctx)
      }
      state.provided = [...provided]
      process.stderr.write(
        `[extension] ${config.extensionId} 服务继承：skills=${inherited.skills ? '有' : '无'} ` +
          `fs=${inherited.fs ? '有' : '无'} llm=${inherited.llm ? '有' : '无'}\n`
      )

      // T-491 / T-511 刀三：官方 webServer 是全局一张表；路由的真实账现在由
      // `createExtensionEntry` 在**建条目之前与之后**两处取快照相减 —— 因为插件的
      // webServer 路由是它**自己的条目**里注册的，到桥这里已经是「之后」了，桥里再取
      // 前后快照恒为同一刻，差值永远是 0（2026-11-27 实测：dshmarket 63 条被报成 0）。
      const loadedModules = new Set<string>()
      const waitingFor: string[] = []
      for (const entry of config.entries) {
        if (loadedModules.has(entry.spec)) continue
        loadedModules.add(entry.spec)
        const mod: unknown = await import(entry.spec)
        // T-416：`import()` 回的是 namespace，cordis 只认函数/带 apply 的对象。
        const fiber = await ctx.plugin(pickPluginModule(mod), entry.pluginConfig)
        if (fiber && typeof fiber.dispose === 'function') state.fibers.push(fiber)
        // T-368：inject 的服务不齐时 cordis 不抛，`await ctx.plugin()` 正常返回、fiber 停在 pending。
        // 判据问容器此刻的真状态（`ctx.get`），不看静态名单 —— `webServer` / `connection`
        // 是晚一步才挂上来的，用名单判会把「到得晚」误报成「宿主不提供」。
        const pending = pendingServices(fiber, (name) => ctx.get?.(name) !== undefined || provided.includes(name))
        if (pending.length > 0) {
          waitingFor.push(...pending)
          process.stderr.write(
            `[extension] ${config.extensionId} 等待服务：${pending.join(', ')}（${entry.spec}）\n`
          )
          continue
        }
      }

      // T-475 刀 2：主行装完后装 `cordis.patch.yml` 的附加行（扩展级，一条扩展一次）。
      state.rows = await loadPatchRows({
        extDir: config.dir,
        manifest: config.manifest,
        extensionId: config.extensionId,
        ctx,
        provided,
        loadedModules,
        fibers: state.fibers,
        mainWaiting: waitingFor.length > 0
      })
      deps.syncTools(state, harvested)
      state.packages = [...loadedModules]
      state.waitingFor = [...new Set(waitingFor)]
      // 路由记账（webServer 三表相加）与 `resolveRuntimeStatus` 一起搬到调用方：
      // 那边才看得到插件条目跑完之后的全局路由总数，这里判会把有产出的插件判成「没东西」。
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error)
      state.status = 'failed'
      process.stderr.write(`[extension] ${config.extensionId} 加载失败: ${state.error}\n`)
    }
    return undefined
  })
}

/**
 * T-498：从条目 ctx 里取出 `llm` 的读取面。
 *
 * 只认 `listProviders` 真的是函数 —— 别的形状说明 vendor 没挂成（或那是别人的同名服务），
 * 宁可为 null，不要拿一个假的空目录去喂界面。
 */
export function readLlmDirectoryRuntime(ctx: ContextLike & { get?: (name: string) => unknown }) {
  const llm = ctx.get?.('llm') as
    | {
        listProviders?: () => unknown
        listModels?: (provider: string) => unknown
        prepareCall?: (input: { provider: string; model: string; maxTokens?: number }) => unknown
      }
    | undefined
  if (!llm || typeof llm.listProviders !== 'function') return null
  const listProviders = llm.listProviders.bind(llm)
  return {
    listProviders: () => listProviders() as never,
    ...(typeof llm.listModels === 'function'
      ? { listModels: (provider: string) => llm.listModels?.call(llm, provider) as never }
      : {}),
    ...(typeof llm.prepareCall === 'function'
      ? {
          prepareCall: (input: { provider: string; model: string; maxTokens?: number }) =>
            llm.prepareCall?.call(llm, input) as never
        }
      : {})
  }
}
