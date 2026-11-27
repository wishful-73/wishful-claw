/**
 * T-390 刀 1：平台单例表 —— 插件 `require(specifier)` 能拿到什么。
 *
 * ## 为什么只有 9 个键
 *
 * dsh 前端有 63 个 client 包，但它共享进模块表的只有 9 个（`packages/client/web/src/seed.ts:28-38`）。
 * 其余 54 个包是**插件各自的构建产物**，跟着插件走，不走 require。所以「白名单要开多大」的答案
 * 就是 9，不是 63 —— 表里多开一个键，就多一个插件能拿到的、我们没承诺维护的接口。
 *
 * ## 为什么允许「登记了但没实现」
 *
 * 那 4 个 dsh 包（store / ui-slots / ui-primitives / ui-dockkit）是零依赖、可直编的，
 * 但搬进来是另一刀的事。这一刀先把**键登记齐**：插件 require 它们时得到的是
 * 「壳还没提供 X」而不是「undefined is not a function」—— 后者会让插件作者以为是自己写错了。
 *
 * ## 为什么用 `register` 而不是一次性传对象
 *
 * vendor 那 4 个包是后到的。表要能在运行期补齐（懒加载 / 构建期不同产物），
 * 而插件读到的是**同一个函数**，所以补完之后立刻生效，不需要重启。
 */

/** dsh 的 9 个平台单例，键必须逐字一致 —— 少一个，插件就 require 不到。 */
export const DSH_PLATFORM_MODULE_KEYS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit'
] as const

export type DshPlatformModuleKey = (typeof DSH_PLATFORM_MODULE_KEYS)[number]

export interface PlatformModuleTable {
  /** 命中返回实例，未实现返回 `undefined`（由 loader 统一抛带清单的错）。 */
  resolve(specifier: string): unknown
  /** 已实现的键（错误信息里列的就是它）。 */
  availableKeys(): string[]
  /** 登记了但还没实现的键 —— 面板可以据此说「缺 primitives」。 */
  missingKeys(): string[]
  /** 补一个实现。重复登记覆盖旧的（dev 热更）。 */
  register(specifier: string, value: unknown): void
  /** 某个键到底是「没登记」还是「登记了但值是 undefined」。 */
  state(specifier: string): 'ready' | 'pending' | 'unknown'
}

/**
 * @param provided 现在就有的实现（React 三件套 + cordis 等在接线时传进来）。
 * @param keys 认为「壳应该提供」的键全集，默认 dsh 的 9 个。
 */
export function createPlatformModuleTable(
  provided: Record<string, unknown> = {},
  keys: readonly string[] = DSH_PLATFORM_MODULE_KEYS
): PlatformModuleTable {
  const implementations = new Map<string, unknown>()
  const declared = new Set<string>(keys)

  for (const [specifier, value] of Object.entries(provided)) {
    declared.add(specifier)
    if (value !== undefined) implementations.set(specifier, value)
  }

  return {
    resolve(specifier) {
      return implementations.get(specifier)
    },
    availableKeys() {
      return [...implementations.keys()].sort()
    },
    missingKeys() {
      return [...declared].filter((key) => !implementations.has(key)).sort()
    },
    register(specifier, value) {
      declared.add(specifier)
      if (value === undefined) {
        implementations.delete(specifier)
        return
      }
      implementations.set(specifier, value)
    },
    state(specifier) {
      if (implementations.has(specifier)) return 'ready'
      return declared.has(specifier) ? 'pending' : 'unknown'
    }
  }
}
