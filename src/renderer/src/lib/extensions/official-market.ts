/**
 * T-432：左侧面板「插件」＝官方 dsh 市场的入口。
 *
 * 老大 11-20 10:44 的裁定说得很直白：这个入口存在的**唯一目的**是把官方市场装上、并让它自己画。
 * 所以我们只需要回答两个问题 —— **官方市场装没装**、**开了没开**（T-488 补的第二个）。
 * 其余界面决定（谁画市场、没画出来怎么办）留给组件，让判断只有一处实现、一处测试。
 *
 * 为什么不去看「`settings.section` 座位上有没有条目」：条目要等插件 boot 完才出现，
 * 弹窗开得比 boot 早时会误判成「没装」，用户就会去点一键安装、于是装第二遍。
 * 这里读的是扩展清单（磁盘上的事实），与 boot 时序无关。
 */

import { normalizePackageKey } from './market-availability'

/** 点「一键安装」时交给 npm 的包名。官方发布名就是它。 */
export const OFFICIAL_MARKET_SPEC = 'dshmarket'

/**
 * 认作「官方市场」的归一化包名。
 *
 * 列三个而不是一个：上游改过名、也有 `dsh-agent-plugins-market` 这条另一路分发，
 * 用户自己装的是哪一个都算「市场在场」—— 我们的活是让它跑起来，不是校验他装得对不对。
 * 归一化之后 scope（`@deepseek-ai/`）、版本后缀、`.git` 都已经削掉了。
 */
export const OFFICIAL_MARKET_KEYS: readonly string[] = [
  'dshmarket',
  'dsh-agent-plugins-market',
  'dsh-plugins-market'
]

/** 只要能推出「这个扩展叫什么」的字段就行 —— 别绑死 `ExtensionInstance`，测试也好写。 */
export interface InstalledExtensionLike {
  id?: string
  name?: string
  packageName?: string
  /**
   * T-488：启用与否。缺字段一律按**未启用**算 —— 与 T-457 同一口径
   * （`extension-enablement.ts`：只有显式 `true` 才算启用）。
   */
  enabled?: boolean
}

export interface OfficialMarketHit {
  /** 命中的扩展 id（卸载/停用要用它）。 */
  extensionId: string
  /** 命中的归一化包名，面板上可以照实说「认出来的是 dshmarket」。 */
  key: string
}

/**
 * 这个 pluginId / 包名是不是官方市场。
 *
 * T-434：座位里混着所有插件的条目（550C 也往 `settings.section` 注册），
 * 市场页只该画市场插件那一组 —— 判定口径必须与 `findOfficialMarket` 同一份，
 * 否则「清单说装了」和「座位里认不出」会各说一套。
 */
export function isOfficialMarketId(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  const key = normalizePackageKey(raw)
  return key !== '' && OFFICIAL_MARKET_KEYS.includes(key)
}

/**
 * 在已装扩展里找官方市场。找到返回命中的那一条，找不到返回 `null`。
 *
 * 一个扩展可能同时有 `id` / `name` / `packageName` 三个候选，任一命中即算 ——
 * 第三方壳的清单里这几个字段谁是谁并不统一，只认一个会漏。
 */
export function findOfficialMarket(
  installed: readonly InstalledExtensionLike[]
): OfficialMarketHit | null {
  for (const extension of installed) {
    const extensionId = extension.id?.trim() ?? ''
    const candidates = [extension.id, extension.name, extension.packageName]
    for (const candidate of candidates) {
      if (!isOfficialMarketId(candidate)) continue
      return { extensionId, key: normalizePackageKey(candidate) }
    }
  }
  return null
}

/**
 * T-488：市场入口的三态 —— 「没装」/「装了没启用」/「装了且启用」。
 *
 * 为什么要有这一层：`findOfficialMarket` 只回答「清单里有没有它」，而清单里有不等于
 * 它能画（T-457 之后缺条目／未启用都算关着）。之前组件把这两个问题混成一个 `!== null`
 * 判断，于是「装了没启用」被当成「装了并正常」，一路落到静默兜底的自制目录页。
 *
 * 判据只有一条：**命中的那一条自己**的 `enabled === true` 才算启用；
 * 缺字段、非布尔、命中项没 id 可回查，全算未启用（宁可多问用户一次，不替他决定）。
 */
export type OfficialMarketState =
  | { phase: 'missing' }
  | { phase: 'disabled'; hit: OfficialMarketHit }
  | { phase: 'enabled'; hit: OfficialMarketHit }

export function officialMarketState(
  installed: readonly InstalledExtensionLike[]
): OfficialMarketState {
  const hit = findOfficialMarket(installed)
  if (hit === null) return { phase: 'missing' }
  if (hit.extensionId === '') return { phase: 'disabled', hit }
  const source = installed.find((extension) => (extension.id?.trim() ?? '') === hit.extensionId)
  return source?.enabled === true
    ? { phase: 'enabled', hit }
    : { phase: 'disabled', hit }
}
