/**
 * `@deepseek-ai/dsh-util-workspace-path` 的最小替身（T-394 刀 H）。
 *
 * 搬过来的 `PathLabel.tsx` 只用到 `pathPartsOf` 一个函数 —— 把整包里
 * （文件地址、`dsh-resource://` 协议那一套）引进来没有意义：
 * 那是宿主侧的资源寻址，插件永远碰不到。这里只留纯字符串切分，行为与上游逐字一致。
 */

/** 把路径切成 `{ directory, name }`；`directory` 保留结尾分隔符。 */
export function pathPartsOf(value: string): { readonly directory: string; readonly name: string } {
  const trimmed = value.replace(/[/\\]+$/, '')
  if (trimmed === '') return { directory: '', name: value }
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  return { directory: trimmed.slice(0, cut), name: trimmed.slice(cut) }
}
