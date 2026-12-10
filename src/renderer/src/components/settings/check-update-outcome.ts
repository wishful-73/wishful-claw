import type { UpdateCheckResult } from '@shared/updater/types'

/**
 * 设置页「检查更新」拿到结果之后该做什么。
 *
 * 抽成纯函数是为了能测 —— 需求 #13 的 bug 正是「分支漏了一种情况」：
 * 旧实现只写了 `!success` 和 `!available` 两条，`available === true` 时什么都不做，
 * 而 `App` 那条自动弹窗又被 `silentAnnounce` 挡住，于是用户点了完全没反应。
 *
 * 这里把「有更新」显式建模成第三种结果，漏掉就不再是静默，而是类型不完整。
 */
export type CheckOutcome =
  /** 请求失败：把壳侧翻好的人话原样报给用户。 */
  | { kind: 'error'; message: string }
  /** 没有新版本。 */
  | { kind: 'up-to-date' }
  /** 有新版本，且拿得到更新上下文 → 打开更新弹窗。 */
  | { kind: 'open-dialog' }
  /** 有新版本但拿不到上下文 → 至少弹一条可见提示，绝不静默。 */
  | { kind: 'announce'; version: string }

/**
 * @param result `update:check` 的返回值
 * @param hasContext 是否能拿到 `UpdateContext`（正常情况恒为 true，`SettingsPage` 总在 Provider 里）
 */
export function decideCheckOutcome(result: UpdateCheckResult, hasContext: boolean): CheckOutcome {
  if (!result.success) {
    return { kind: 'error', message: result.error }
  }
  if (!result.available) {
    return { kind: 'up-to-date' }
  }
  if (hasContext) {
    return { kind: 'open-dialog' }
  }
  return { kind: 'announce', version: result.latestVersion ?? '' }
}
