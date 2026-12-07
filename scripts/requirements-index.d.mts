/** `scripts/requirements-index.mjs` 的类型声明。
 *
 * 生成器本身是纯 JS、靠 `node scripts/requirements-index.mjs` 直接跑，
 * 但 `tests/requirements-index-dispatch` 要 import 它做回归，而 tsconfig.test
 * 没开 allowJs —— 没声明就报 TS7016。这里只写被测试用到的两个纯函数，
 * 顺手把返回值收窄成字面量联合，免得测试里把 `'waitng'` 这种手滑写成合法值。
 */

/** 一张单据在总览里的归类。 */
export type RequirementKind = 'waiting' | 'done' | 'open' | 'unknown'

/** T-582：这条待验收该谁去点。`unknown` = 状态行没写「验：」，要人回头补。 */
export type VerifyBy = 'agent' | 'boss' | 'unknown'

export function classify(status: string | null | undefined): RequirementKind

export function pickVerifyBy(status: string | null | undefined): VerifyBy

/** T-589：把行尾压成 LF，**只用于比较**（`--check` 不再被 CRLF/LF 差异判成过期）。 */
export function normalizeEol(text: string): string
