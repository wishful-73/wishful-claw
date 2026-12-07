/**
 * T-574：同一会话里标题撞名时，后来的那个加 ` (2)`、` (3)`（老大 2026-12-04 定的方案）。
 *
 * 为什么需要它：dock 上的 tab 只显示标题，两个 tab 标题一样（agent 用两条命令各开一个、
 * 或者两条命令的前 40 字相同），用户和模型都只能靠 `terminalId` 区分，而 dock 不显示 id。
 *
 * **只改标题，不改任何身份**：`id`、复用规则（带 `terminalId` 就写进那一个）、账本里的其它字段
 * 一律不动。所以这条改动最坏的结果只是「标题多两个字符」，不会让哪条命令写错 tab。
 *
 * 与 C# 侧 `Terminal/TerminalTitle.cs` 是同一套口径（双轨期两边必须给出同一个标题，
 * 否则换后端就能看出差别）；纯函数、不读账本、不读时钟，范围由调用方给定。
 */

/** 序号上限。撞到 1000 个同名 tab 不是要修的问题，是账本配额（32）先拦住。 */
const MAX_ORDINAL = 1000

/**
 * 在 `taken` 里挑一个空位。空标题原样返回（回落由调用方决定，这里不造名字）。
 *
 * 取号规则是「最小的空闲序号」，不是「已用的个数 + 1」：`build`、`build (3)` 并存时，
 * 新的 `build` 应当落成 `build (2)` 而不是 `build (4)` —— 否则关掉中间那个 tab 之后，
 * 序号会越跳越大，用户看到一排 `build (7)` 却只有三个 tab。
 *
 * 大小写与前后空格都不折叠：dock 上 `Build` 和 `build` 是肉眼可分的两个标题，
 * 替用户「认出这是同一个」属于猜，不在这条改动的职责里。
 */
export function resolveUniqueTerminalTitle(baseTitle: string, taken: readonly string[]): string {
  const trimmed = baseTitle.trim()
  if (trimmed.length === 0) return ''
  if (!taken.includes(trimmed)) return trimmed

  for (let ordinal = 2; ordinal < MAX_ORDINAL; ordinal += 1) {
    const candidate = `${trimmed} (${ordinal})`
    if (!taken.includes(candidate)) return candidate
  }

  // 账本上限是 32 个会话，走到这里说明调用方给的范围不合常理。
  // 与其抛异常把「起一个终端」变成失败，不如原样返回 —— 重名只是不好区分，不是错数据。
  return trimmed
}
