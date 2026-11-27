/**
 * T-387：市场卡片上那句「能不能跑」的判定。
 *
 * ## 为什么不能按分类判
 *
 * 上一版是 `category !== 'ui'` —— 按分类一刀切，于是所有 `ui` 类（皮肤、布局）
 * 全被标成「仅 dsh 可运行」、按钮直接禁用。可 T-382~T-385 做的恰恰是让这些插件能跑：
 * 皮肤走 theme token / styles.insert，布局走 slots。分类只能说「它是干什么的」，
 * 说不了「我们这儿跑不跑得动」—— 后者只有装完实测才知道。
 *
 * ## 所以这里只说三种实测结论
 *
 * - `ready`  —— 装完、加载成功、有产物；
 * - `waiting`—— 装完但在等依赖（带缺谁），**可恢复**；
 * - `failed` —— 装完但真坏了（带原因）。
 *
 * 没装的一律 `unknown`：不许猜。最多把 `inject` 里声明的服务数当**事实**摆出来，
 * 不附结论（「声明 2 个服务」不是「跑不了」）。
 */

/** 一条 `extension/list` 回来的实测状态。字段与 T-385 的 `states[]` 对齐。 */
export interface RuntimeStateRow {
  extensionId: string
  status: 'ready' | 'waiting' | 'failed'
  waitingFor: string[]
  error: string | null
}

export type MarketAvailabilityKind = 'unknown' | 'ready' | 'waiting' | 'failed'

export interface MarketAvailability {
  kind: MarketAvailabilityKind
  /** 命中的已装扩展 id；没命中是 null。 */
  extensionId: string | null
  /** `waiting` 时缺的服务名。 */
  waitingFor: string[]
  /** `failed` 时的原因首句；其余为 null。 */
  reason: string | null
}

/** 市场条目里参与匹配的字段（只取这三样，别的用不上）。 */
export interface MarketItemIdentity {
  id: string
  npm?: string
  repo?: string
}

/** 已装扩展的最小面（不依赖 ExtensionInstance 全量字段，便于测试）。 */
export interface InstalledIdentity {
  id: string
  name?: string
}

/**
 * 归一化一个「可能是包名」的字符串：小写、去 scope、去版本、去 `.git`。
 *
 * 三种输入都要能落到同一个键上，否则匹配永远差一口气：
 * `@deepseek-ai/dsh-tool-fs` / `dsh-tool-fs` / `https://github.com/x/dsh-tool-fs.git`。
 */
export function normalizePackageKey(raw: string): string {
  let key = raw.trim().toLowerCase()
  if (!key) return ''
  // 仓库 URL：取最后一段
  const slash = key.lastIndexOf('/')
  if (slash >= 0) key = key.slice(slash + 1)
  if (key.endsWith('.git')) key = key.slice(0, -4)
  // 版本后缀 `pkg@1.2.3`
  const at = key.lastIndexOf('@')
  if (at > 0) key = key.slice(0, at)
  return key
}

/** 市场条目能代表的全部键（任一命中即认为「这个插件已经装了」）。 */
export function marketIdentityKeys(item: MarketItemIdentity): string[] {
  const keys = [item.id, item.npm, item.repo]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(normalizePackageKey)
  return [...new Set(keys.filter(Boolean))]
}

/**
 * 把 `extension/list` 回来的东西解析成实测行。
 *
 * 拿不到（`{error}` / 形状不对 / 老版本没有 `states`）就返回空数组 ——
 * 空数组在这里的语义是「没有实测数据」，卡片据此保持 `unknown`，不会退化成瞎猜。
 */
export function parseRuntimeStates(raw: unknown): RuntimeStateRow[] {
  if (!raw || typeof raw !== 'object') return []
  const states = (raw as { states?: unknown }).states
  if (!Array.isArray(states)) return []
  const rows: RuntimeStateRow[] = []
  for (const item of states) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const extensionId = typeof row.extensionId === 'string' ? row.extensionId : ''
    const status = row.status
    if (!extensionId) continue
    if (status !== 'ready' && status !== 'waiting' && status !== 'failed') continue
    rows.push({
      extensionId,
      status,
      waitingFor: Array.isArray(row.waitingFor)
        ? row.waitingFor.filter((name): name is string => typeof name === 'string')
        : [],
      error: typeof row.error === 'string' && row.error.trim() ? row.error : null
    })
  }
  return rows
}

/** 首个句号/换行前的内容 —— 卡片只有一行位置放原因。 */
function firstSentence(text: string): string {
  const cut = text.split(/[\n。]/)[0] ?? text
  return cut.trim().slice(0, 80)
}

/**
 * 判定一个市场条目当前的实测可用性。
 *
 * 匹配顺序：先按归一化包名找已装扩展，再用扩展 id 去实测行里找状态。
 * 找不到就 `unknown` —— 未安装、或装了但这版还没回状态，都归这一类，不猜。
 */
export function resolveMarketAvailability(input: {
  item: MarketItemIdentity
  installed: readonly InstalledIdentity[]
  states: readonly RuntimeStateRow[]
}): MarketAvailability {
  const keys = marketIdentityKeys(input.item)
  const hit = input.installed.find((extension) => {
    const candidates = [extension.id, extension.name]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map(normalizePackageKey)
    return candidates.some((key) => keys.includes(key))
  })
  if (!hit) return { kind: 'unknown', extensionId: null, waitingFor: [], reason: null }

  const state = input.states.find((row) => row.extensionId === hit.id)
  if (!state) return { kind: 'unknown', extensionId: hit.id, waitingFor: [], reason: null }
  if (state.status === 'ready') {
    return { kind: 'ready', extensionId: hit.id, waitingFor: [], reason: null }
  }
  if (state.status === 'waiting') {
    return {
      kind: 'waiting',
      extensionId: hit.id,
      waitingFor: [...state.waitingFor],
      reason: state.error ? firstSentence(state.error) : null
    }
  }
  return {
    kind: 'failed',
    extensionId: hit.id,
    waitingFor: [],
    reason: state.error ? firstSentence(state.error) : null
  }
}
