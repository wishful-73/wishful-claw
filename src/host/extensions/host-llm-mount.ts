/*
 * T-468：把 `llm` / `agentDefaultModel` 挂到插件的 ctx 上。
 *
 * 为什么要拆成两片：
 *   - `host-llm-service.ts` 是**纯逻辑**：读 provider 快照、把 dsh 的请求拍平、吐 chunk，
 *     单测能直接跑（`tests/host-llm-adapter`，不碰 vendor）。
 *   - 这个文件才碰运行期：`loadVendorModule('@deepseek-ai/dsh-llm')` 挂 `LlmRuntime`，
 *     再把 adapter 注册进去。vendor 解析失败就返 `'none'`，让插件继续停在「缺 llm」——
 *     那是看得见的，不是静默降级。
 *
 * 探针见 `.wishful-claw/notes/probe-t468-llm-runtime.mjs`（vendor `LlmRuntime` 在裸 cordis 里
 * 能挂、`ctx.get('llm')` 拿得到、鸭子 adapter 够用）。
 */

import { loadVendorModule } from './dsh-platform'
import {
  createHostLlmAdapter,
  createHostLlmDeps,
  hostDefaultSelection,
  type HostLlmDeps,
  type HostLlmRegistration,
  type HostLlmSelection
} from './host-llm-service'

/** 我们只用到 ctx 的 `provide` / `plugin` / `get`（与 fs / skills 挂载同口径）。 */
export interface HostLlmContext {
  provide: (name: string, value: unknown) => void
  plugin?: (module: unknown, config?: unknown) => unknown | Promise<unknown>
  get?: (name: string) => unknown
}

/** `LlmRuntime` 那面我们真正用到的形状（vendor 的类不 import，只鸭子取用）。 */
interface HostLlmRuntimeLike {
  registerAdapter: (providers: string[], adapter: unknown) => HostAdapterHandle
}

interface HostAdapterHandle {
  (): void
  replace?: (providers: string[]) => void
}

/**
 * 挂上 `llm` + `agentDefaultModel`。
 *
 * `deps` 默认走宿主真实现（读 `ai-provider` 目录 + Worker 的 `provider/complete`），
 * 测试可以整条换掉。
 * T-509 刀二：`llm` 只在共享容器挂一次 —— 条目 ctx 是它的子 ctx，`ctx.get('llm')` 天然继承。
 * 原来的进程级门闩（`llmBackendMounted`）是为「条目先行」打的补丁，顺序摆正后已删。
 */
export async function provideHostLlm(
  ctx: HostLlmContext,
  deps: HostLlmDeps = createHostLlmDeps()
): Promise<'vendor' | 'none'> {
  // 幂等复用：容器上已有 `llm`，只补 `agentDefaultModel` 绑定（adapter 已在同一实例上注册过）。
  if (ctx.get?.('llm') !== undefined) {
    const reused = ctx.get?.('llm') as HostLlmRuntimeLike | undefined
    if (!reused || typeof reused.registerAdapter !== 'function') return 'none'
    ctx.provide('agentDefaultModel', createAgentDefaultModel(deps, null, createHostLlmAdapter(deps)))
    return 'vendor'
  }
  try {
    const mod = await loadVendorModule('@deepseek-ai/dsh-llm')
    const Runtime = (mod as { LlmRuntime?: unknown } | null)?.LlmRuntime
    if (typeof Runtime !== 'function' || typeof ctx.plugin !== 'function') return 'none'
    await ctx.plugin(Runtime, {})

    const llm = ctx.get?.('llm') as HostLlmRuntimeLike | undefined
    if (!llm || typeof llm.registerAdapter !== 'function') return 'none'

    const adapter = createHostLlmAdapter(deps)
    const initial = deps.providers().map((provider) => provider.id)
    // 空集合不能注册（上游 `registerAdapter([])` 直接抛 `INVALID_ADAPTER`）。
    const handle = initial.length > 0 ? llm.registerAdapter(initial, adapter) : null
    ctx.provide('agentDefaultModel', createAgentDefaultModel(deps, handle, adapter))
    return 'vendor'
  } catch (error) {
    process.stderr.write(
      `[extension] llm 服务挂载失败：${error instanceof Error ? error.message : String(error)}\n`
    )
    return 'none'
  }
}

/**
 * 路由表要对得上「此刻的 provider 快照」。
 *
 * 路由集合是注册那一刻定下的，用户随后在设置里加一个 provider，插件的选择器不该等到
 * 重开插件才看见 —— 每次被问（`currentSelection`）先对一次账，变了就 `replace()`
 * （上游的原子替换，不会出现「半张表」）。
 */
function syncRoutes(
  handle: HostAdapterHandle | null,
  deps: HostLlmDeps,
  adapter: HostLlmRegistration
): void {
  if (!handle?.replace) return
  const next = deps.providers().map((provider) => provider.id)
  if (adapter.routes.length === next.length && adapter.routes.every((id, index) => id === next[index])) return
  try {
    handle.replace(next)
    adapter.routes = next
  } catch (error) {
    process.stderr.write(
      `[extension] llm 路由刷新失败：${error instanceof Error ? error.message : String(error)}\n`
    )
  }
}

/**
 * `agentDefaultModel` 的最小面。
 *
 * 插件 `ai.js` 只读 `currentSelection()`：没显式选过就跟随宿主默认（第一个可用 provider
 * 的第一个模型）。`saveSelection()` 对齐 dsh 的契约，但只落在本进程内存里 ——
 * 「把插件的默认模型写进宿主设置」不是这一轮的事（见需求单「不做什么」）。
 */
function createAgentDefaultModel(
  deps: HostLlmDeps,
  handle: HostAdapterHandle | null,
  adapter: HostLlmRegistration
): unknown {
  let override: HostLlmSelection | null = null
  return {
    currentSelection: (): HostLlmSelection | null => {
      syncRoutes(handle, deps, adapter)
      return override ?? hostDefaultSelection(deps.providers())
    },
    saveSelection: (selection: unknown): void => {
      const record = selection as { provider?: unknown; model?: unknown } | null
      const provider = typeof record?.provider === 'string' ? record.provider.trim() : ''
      const model = typeof record?.model === 'string' ? record.model.trim() : ''
      override = provider && model ? { provider, model } : null
    }
  }
}
