/*
 * `electron` 的最小桩，只给 tests/diagnostics-log-bypass 用。
 *
 * 存在理由：`src/main/lib/logger.ts` 本身不碰 electron，但它经 `./data-dir`
 * 间接引用 `app.isPackaged`。测试要验的是「日志过滤」这件事，不该为此拉起整个
 * Electron 运行时，所以用 esbuild `--alias:electron=...` 把这一层替掉。
 *
 * 只实现被真正读到的那一个字段。加新字段时如果这里没跟上，测试会**立刻**红，
 * 而不是悄悄行为不对 —— 这是刻意的：桩要窄。
 */

export const app = {
  isPackaged: false
}
