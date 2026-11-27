/**
 * T-492：市场装的插件，账在 dshmarket 手里 —— 我们只读，绝不改写。
 *
 * ## 为什么要有这个文件
 *
 * 老大 2026-11-25 15:02：「市场是怎么读的，我们就怎么读啊，这里不进行伪造处理之类」。
 * 所以这里逐条照抄 `dshmarket/lib/` 的读法，连「用 `!== undefined` 而不是 `??`」
 * 这种细节都不改。少抄一条，我们和市场就会对同一个插件给出两个答案 ——
 * 用户看到的是「我在插件市场上看到是启用的」（14:45 原话），我们这边却按关着处理，
 * 启动动画的插槽因此永远不生效。
 *
 * ## 照抄了什么（两本账）
 *
 * 1. `readInstalled`（`dshmarket/lib/profile.js:56`）：`<profile>/package.json` 的
 *    `dependencies`，排除 `INBOX_BUNDLES`——那三个是档案模板自己装的，不算用户装的
 *    （整片 scope 过滤会把社区包也藏掉，#28）。
 * 2. `readMarketState` 的 `disabled`（`dshmarket/lib/hot.js:453`）：
 *    `<profile>/.dsh-market/state.json` 的 `disabled` 字段，**只有它是 `undefined`
 *    时才**回落到 `disabledSkins`。注意是 `!== undefined` 而不是 `??` —— `null`
 *    也算「有这个字段」，此时禁用集为空，不是回落。
 *
 * 结论照抄 `dshmarket/lib/routes.js:1674`：`enabled = !disabled.has(name)`。
 *
 * ## 故意没抄的（第三本账），以及代价
 *
 * 市场还读第三本账 `cordis.patch.yml`（`patch.js:235` `readUserPatchState` +
 * `patch.js:602` `packagePatchFlags`），用来认「手工改文件 / dsh CLI / 别的插件管理器」
 * 做的启停。那本账必须拿 `host.loader.entries()` 的**真实 loader 树**做 name 比对
 * （#1113：包改名留下的旧行不该算数），而我们给市场的是 `extension-service-stubs.ts`
 * 里那份「扫目录 + 读 extension.json」拼出来的只读视图，不是 cordis 真树。
 * 用近似视图硬顶，专挑「包改名」这种正是 #1113 要治的场景静默给出错答案 ——
 * 那比不做更坏（路线甲：要么真、要么没有，不给半真的）。
 *
 * **代价说清楚**：只在 `cordis.patch.yml` 里被手工关掉的插件，我们这边仍按市场
 * `state.json` 读，可能读成「启用」。市场自己的界面会显示正确值，用户在那儿看得见。
 * 这条差异登记在 T-492 单据里，不假装等价。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataPath } from '../lib/data-dir'
import { isExtensionEnabled } from './extension-enablement'

/** 逐字照抄 `dshmarket/lib/profile.js:50` 的 `INBOX_BUNDLES`。 */
export const INBOX_BUNDLES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless'
])

/** 照抄 `dshmarket/lib/hot.js:90` 的 `HOT_DIR`。 */
const HOT_DIR = '.dsh-market'
const MARKET_STATE_FILE = 'state.json'
const PROFILE_PACKAGE_FILE = 'package.json'

/** 市场的 profile 目录：市场把 `<dataDir>/extensions` 当成自己的 profile（见 T-492 §四.3）。 */
export function defaultProfileDir(): string {
  return resolveDataPath('extensions')
}

/**
 * 读一份 JSON，读不出来给 `undefined`。
 *
 * 比上游多一步去 BOM：`JSON.parse` 不跳 BOM，记事本另存就会让整份文件「读不出来」。
 * 这是编码层面的容错，不改变判据本身。
 */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

/** npm 包名 → 它在 `extensions/` 下的目录名（`@scope/name` 落地叫 `name`）。 */
export function toDirectoryId(packageName: string): string {
  const slash = packageName.lastIndexOf('/')
  return slash >= 0 ? packageName.slice(slash + 1) : packageName
}

/**
 * 照抄 `readInstalled`（`profile.js:56`）：社区依赖项，in-box bundle 排除掉。
 * 返回值保留 npm 包名——判断禁用时市场用的是包名，不是目录名。
 */
export function readInstalled(profileDir: string = defaultProfileDir()): Map<string, string> {
  const installed = new Map<string, string>()
  const manifest = readJson(join(profileDir, PROFILE_PACKAGE_FILE))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return installed

  const dependencies = (manifest as { dependencies?: unknown }).dependencies
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    return installed
  }

  for (const [name, spec] of Object.entries(dependencies as Record<string, unknown>)) {
    if (INBOX_BUNDLES.has(name)) continue
    installed.set(name, typeof spec === 'string' ? spec : '')
  }
  return installed
}

/** 照抄 `hot.js:297` 的 `uniqueStrings`：只留非空字符串，去重，保序。 */
function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/**
 * 照抄 `readMarketState` 的 `disabled` 一段（`hot.js:453`）：
 * `state.disabled !== undefined ? state.disabled : state.disabledSkins`。
 *
 * 字段缺失（文件不存在、JSON 坏了）与市场一致地当成「没有禁用项」。
 */
export function readMarketDisabled(profileDir: string = defaultProfileDir()): Set<string> {
  const state = readJson(join(profileDir, HOT_DIR, MARKET_STATE_FILE))
  if (!state || typeof state !== 'object' || Array.isArray(state)) return new Set()

  const record = state as { disabled?: unknown; disabledSkins?: unknown }
  const raw = record.disabled !== undefined ? record.disabled : record.disabledSkins
  return new Set(uniqueStrings(raw))
}

export interface MarketInventory {
  /** 目录名 → npm 包名。判断「是不是市场装的」用这个表。 */
  installed: Map<string, string>
  /** 市场记的禁用项，原样保留（可能是包名，也可能是目录名）。 */
  disabled: Set<string>
}

interface Cache {
  key: string
  stamp: string
  value: MarketInventory
}

let cache: Cache | null = null

/** 两个源文件的戳；任一变了就重算（市场随时可能在写）。 */
function stampOf(profileDir: string): string {
  const stamp = (path: string): string => {
    try {
      const info = statSync(path)
      return `${info.mtimeMs}:${info.size}`
    } catch {
      return 'missing'
    }
  }
  return [
    stamp(join(profileDir, PROFILE_PACKAGE_FILE)),
    stamp(join(profileDir, HOT_DIR, MARKET_STATE_FILE))
  ].join('|')
}

/** 市场那两本账的当前快照（按 mtime + size 缓存）。 */
export function readMarketInventory(profileDir: string = defaultProfileDir()): MarketInventory {
  const stamp = stampOf(profileDir)
  if (cache !== null && cache.key === profileDir && cache.stamp === stamp) return cache.value

  const installedByPackage = readInstalled(profileDir)
  const installed = new Map<string, string>()
  for (const packageName of installedByPackage.keys()) {
    installed.set(toDirectoryId(packageName), packageName)
  }

  const value: MarketInventory = { installed, disabled: readMarketDisabled(profileDir) }
  cache = { key: profileDir, stamp, value }
  return value
}

/** 这个插件是不是市场装的（在 `dependencies` 里、且不是 in-box bundle）。 */
export function isMarketManaged(id: string, profileDir: string = defaultProfileDir()): boolean {
  return readMarketInventory(profileDir).installed.has(id)
}

/**
 * 市场怎么判它启用没启用 —— 照抄 `routes.js:1674` 的 `!(disabled.has(name))`。
 *
 * 禁用集里可能是包名也可能是目录名，两个都比一遍：市场上写进去的历来是包名，
 * 但手工编辑过的 state.json 写过目录名的情况没法排除，漏比一个就是「明明关了还在跑」。
 */
export function isMarketEnabled(id: string, profileDir: string = defaultProfileDir()): boolean {
  const inventory = readMarketInventory(profileDir)
  const packageName = inventory.installed.get(id)
  if (packageName === undefined) return false
  return !inventory.disabled.has(packageName) && !inventory.disabled.has(id)
}

/**
 * T-492 的统一判据：**市场装的按市场账，其余按我们自己的账**，两边互不覆盖。
 *
 * 我们自己的账仍是 T-457 那条「只有显式 `enabled === true` 才算启用」——
 * 自研插件（有目录、不在 `dependencies` 里）的规矩一个字没松。
 */
export function shouldLoadExtension(id: string, profileDir: string = defaultProfileDir()): boolean {
  if (isMarketManaged(id, profileDir)) return isMarketEnabled(id, profileDir)
  return isExtensionEnabled(id)
}

/** 只给测试用：清掉缓存，别让上一个夹具的账漏到下一个。 */
export function resetMarketInventoryCache(): void {
  cache = null
}
