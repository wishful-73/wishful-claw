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

/**
 * 假的 `ipcMain`（T-160）。
 *
 * `channel-handler-utils.ts:7` 静态 import 了它，用于
 * `registerChannelMessagePackHandler` 里注册 IPC handler。sidecar 不走壳的
 * IPC 注册表 —— 它的方法表是 `main.mjs` 的 `handlers` 对象 —— 所以这里
 * **全空实现**：调了不算错，也不做事。
 *
 * 之所以不抛异常：`registerChannelHandlers()` 是整套渠道 handler 的注册入口，
 * 有人在 sidecar 里顺手调一下不会得到任何回报，但也不该把进程炸掉。
 * 真出问题的会是「调用方以为注册成功了、实际没有」，那属于调用方的判断错误，
 * 不是 shim 该替他兜的。
 */
export const ipcMain = {
  handle() {},
  handleOnce() {},
  on() {},
  once() {},
  removeHandler() {},
  removeAllListeners() {}
}

/**
 * 假的 `BrowserWindow`（T-160）。
 *
 * 唯一用途是微信扫码登录：`qr-page-capture.ts` 渲染一个 HTML 二维码页，
 * 再 `capturePage()` 截成图。**纯 Node 没有浏览器进程**，这件事在 sidecar 里
 * 从根本上做不到 —— 不是少个 shim 的问题。
 *
 * 所以构造时就抛，且信息说清怎么绕：
 * - 飞书扫码授权（`feishu-install.ts`）是纯 HTTP，不受影响；
 * - 微信扫码登录仍是缺口，需要壳自己开 WebView2 截屏，或在渲染层用 DOM 截图。
 *
 * 之所以让它在 `new` 时抛而不是 import 时抛：`channel-weixin-handlers.ts`
 * 会静态 import 这个模块，import 阶段就炸会让 `plugin:weixin:send-image`
 * 这类**不需要浏览器**的功能一起废掉。
 */
export class BrowserWindow {
  constructor() {
    throw new Error(
      'sidecar 里没有 Electron BrowserWindow，无法截取页面（微信扫码登录缺口，见 T-160）'
    )
  }
}

export default { app, ipcMain, BrowserWindow }
