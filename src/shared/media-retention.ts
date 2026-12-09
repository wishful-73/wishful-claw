/**
 * 媒体文件（聊天图 / 截图 / 音频 / 剪贴板图）保留期设置口径（T-597）。
 *
 * 壳侧的清理器是 Rust（`src/tauri/src/media_retention.rs`），它按
 * `settings/general.json` 里本文件这份 Zustand persist 的 `mediaRetentionDays`
 * 读保留期；**两边的默认值 30 与夹取区间 [1, 3650] 必须一致**，
 * 改这里就要同步改那边（`DEFAULT_KEEP_DAYS` / `clamp_keep_days`）。
 */

/** 默认保留 30 天（老大 2026-12-07 09:56 定案）。 */
export const DEFAULT_MEDIA_RETENTION_DAYS = 30

/** 上限：3650 天 ≈ 10 年，等价于「基本别删」。 */
export const MAX_MEDIA_RETENTION_DAYS = 3650

/** 下限：1 天。「全删」不该是手滑能撞到的状态。 */
export const MIN_MEDIA_RETENTION_DAYS = 1

/** 夹到 [1, 3650] 的整数；非法值回默认。 */
export function clampMediaRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_MEDIA_RETENTION_DAYS
  return Math.min(
    MAX_MEDIA_RETENTION_DAYS,
    Math.max(MIN_MEDIA_RETENTION_DAYS, Math.floor(days))
  )
}
