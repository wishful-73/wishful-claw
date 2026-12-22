/**
 * T-626-76：市场插件工具归属收割。
 *
 * ## 为什么得有
 *
 * 市场装的 dsh 插件清单里没有 `tools`（包只在 package.json 写 `main`）。此前的收割只认
 * 清单声明的名字（`harvestDeclaredTools`，D-003），于是 cheso 的 8 个 `cheso_*` 工具
 * 注册进官方 `tools` 注册表了，我们的 `state.tools` 仍是空 —— `use_capability` 看不到，
 * agent 也调不到。
 *
 * ## 怎么归属
 *
 * 不给插件打补丁、不按工具名猜：cordis 的服务方法按调用者 ctx 绑定（`Service` 的 tracker），
 * 所以 `tools.register` 被调用时 `this.ctx` 是**插件自己的 ctx**，`fiber.entry.options.id`
 * 就是它所在 Loader 条目的 id（`include:cheso` → 归一成 `cheso`，与 `RuntimeState.entryIds`
 * 同一套 id）。在树上条目 apply 之前（`mountLoaderIncludes` 之前）把
 * `ToolsService.prototype.register` 包一层：
 *
 * - 记录 `{ entryId, definition }` 进本模块的注册表；
 * - 触发订阅回调（插件后注册/重载后注册也能被对应扩展的 `RuntimeState` 收到）；
 * - 原样调用官方 `register`，行为一个字不改。
 *
 * `dsh-platform` 的 `loadVendorModule` 与树上条目 import 的是同一个 ESM 模块实例
 *（同一 URL 缓存），改原型对树上那份同样生效。
 */

import { loadVendorModule } from './dsh-platform'

export interface RegisteredToolEntry {
  entryId: string
  definition: Record<string, unknown>
}

type RegisteredToolListener = (entry: RegisteredToolEntry) => void

const registered: RegisteredToolEntry[] = []
const listeners = new Set<RegisteredToolListener>()
let instrumented = false

/** 条目 id 归一：Loader 的全局 id 是 `include:<本地 id>`，我们账上是本地 id。 */
export function normalizeEntryId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.startsWith('include:') ? trimmed.slice('include:'.length) : trimmed
}

interface FiberLike {
  entry?: { options?: { id?: unknown }; id?: unknown }
  options?: { id?: unknown }
}

function callerEntryId(service: unknown): string | null {
  const ctx = (service as { ctx?: { fiber?: FiberLike } } | null)?.ctx
  const fiber = ctx?.fiber
  return normalizeEntryId(fiber?.entry?.options?.id ?? fiber?.options?.id ?? fiber?.entry?.id)
}

/**
 * 把官方 `ToolsService.prototype.register` 包一层归属记录。幂等；拿不到 vendor 包返回 false。
 * 必须在 Loader 树上的条目 apply 之前调用（`ensureShared` 里排在 `mountLoaderIncludes` 前）。
 */
export async function instrumentToolsRegistry(): Promise<boolean> {
  if (instrumented) return true
  const mod = await loadVendorModule('@deepseek-ai/dsh-tools')
  const proto = (mod as { ToolsService?: { prototype?: { register?: unknown } } } | null)?.ToolsService?.prototype
  if (!proto || typeof proto.register !== 'function') return false
  const original = proto.register as (this: unknown, definition: unknown, options?: unknown) => unknown
  proto.register = function (this: unknown, definition: unknown, options?: unknown): unknown {
    try {
      const entryId = callerEntryId(this)
      const record = definition as Record<string, unknown> | null
      if (entryId && record && typeof record.name === 'string' && record.name) {
        const entry: RegisteredToolEntry = { entryId, definition: record }
        registered.push(entry)
        for (const listener of listeners) {
          try {
            listener(entry)
          } catch {
            // 订阅方自己的错不影响官方注册
          }
        }
      }
    } catch {
      // 归属失败不拦官方注册
    }
    return original.call(this, definition, options)
  }
  instrumented = true
  return true
}

/** 某扩展条目（可能多条：本体 / 桥）注册过的工具定义，按注册顺序去重（同名取最后一条）。 */
export function toolsRegisteredByEntries(entryIds: readonly string[]): Record<string, unknown>[] {
  if (entryIds.length === 0) return []
  const ids = new Set(entryIds.map(normalizeEntryId).filter((id): id is string => id !== null))
  if (ids.size === 0) return []
  const byName = new Map<string, Record<string, unknown>>()
  for (const item of registered) {
    if (!ids.has(item.entryId)) continue
    byName.set(String(item.definition.name), item.definition)
  }
  return [...byName.values()]
}

/** 订阅新注册（已订阅后注册进来的工具能即时进扩展账）。 */
export function onToolRegistered(listener: RegisteredToolListener): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}
