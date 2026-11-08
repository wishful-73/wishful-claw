/**
 * `electron` 的极简替身（T-150 步骤 3）。
 *
 * ## 为什么需要它
 *
 * 渠道运行时（`src/main/channels/`）整块要搬进 sidecar，但它是 Electron 主进程
 * 代码，全树有 **1 处** `import { app } from 'electron'`
 * （`plugin-command-handlers.ts:9`），只用到两个 API：
 *
 * ```ts
 * const isDev = !app.isPackaged
 * path.join(app.getAppPath(), 'resources', 'agents', 'templates')
 * ```
 *
 * 所以不需要移植 Electron，只需要让这两行在纯 Node 下也能算出合理值。
 *
 * ## 为什么用 esbuild alias
 *
 * 打包时把 `electron` 这个模块名**别名到本文件**（见 `scripts/build-sidecar.mjs`），
 * `channels/` 目录一行都不用改。这样将来从主仓同步 `channels/` 时**零冲突** ——
 * 我们没有在那些文件里留下任何 sidecar 专属的痕迹。
 *
 * 反过来做（在每个文件里加 `if (isSidecar)` 分支）会让每次同步都撞车，
 * 而且撞车点分散在 46 个文件里。
 *
 * ## 两个值怎么定
 *
 * - `isPackaged`：sidecar 认为自己是**打包态**。理由：它跑的是外部脚本而不是
 *   源码树内的入口，`getAppPath()` 指向的也是它自己的安装目录。
 *   实际用途只有「决定 templates 目录路径」，而两条路径都带 fallback。
 * - `getAppPath()`：返回 sidecar 脚本所在目录的**上一级**。
 *   `plugin-command-handlers.ts:85` 拼的是 `<appPath>/resources/agents/templates`，
 *   所以要让 `resources/` 落在 sidecar 目录旁边。
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * 假的 `app`。只实现被用到的那两个成员，**故意不实现别的** ——
 * 将来有人往 `channels/` 里加新的 `app.xxx` 调用，会立刻得到
 * `undefined is not a function` 而不是静默拿到错误值。
 */
export const app = {
  isPackaged: true,

  /**
   * 与 Electron 的 `app.getAppPath()` 语义对齐：返回「应用根目录」。
   *
   * sidecar 布局假设（与 `sidecar.rs::resolve_entry` 的查找顺序一致）：
   *
   * ```
   * <安装目录>/resources/sidecar/main.mjs   ← here
   * <安装目录>/resources/agents/templates/  ← 目标
   * ```
   *
   * 从 `here` 上溯两级正好是 `<安装目录>`。
   */
  getAppPath() {
    return path.resolve(here, '..', '..')
  }
}

export default { app }
