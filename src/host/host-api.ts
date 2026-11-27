/**
 * 宿主 API —— 取代原本从 `'electron'` 导入的 `app` / `ipcMain` / `BrowserWindow`。
 *
 * ## 为什么需要这一层
 *
 * `src/host` 是渠道运行时（channels + 其 IPC handler），从旧实现同步过来的代码是按
 * 「Electron 主进程」写的，有 6 个模块 `import ... from 'electron'`。本仓 T-170 之后
 * 已经没有 Electron 壳，这些模块只在 sidecar（纯 Node 进程）里跑，所以宿主能力必须
 * 换成纯 Node 实现，否则源码树里永远挂着一条指向 electron 的依赖。
 *
 * T-150 原来用 esbuild 的 `alias` 在打包时把 `electron` 换成一个 `.mjs` 替身。
 * 那套办法能让 channels 零改动，但代价是 **typecheck 仍然需要 `electron` 包**
 * （`import 'electron'` 要能解析），于是 electron 永远删不干净。现在把替身提成
 * 正式模块：channels 侧只改 import 路径，行为一字不变，类型检查也不再需要 electron。
 *
 * ## 三个成员各自的语义
 *
 * | 成员 | 本仓里的真实含义 |
 * |---|---|
 * | `app.isPackaged` | **恒为 `false`**。本仓没有 Electron 打包产物；sidecar 是外部 Node 脚本 |
 * | `app.getAppPath()` | 入口脚本向上找到含 `resources/` 的那一层（dev：仓库根；打包：安装目录） |
 * | `ipcMain.*` | **全空实现**。sidecar 不走 Electron 的 IPC 注册表，方法表在 `sidecar/main.mjs` |
 * | `BrowserWindow` | `getAllWindows()` 恒空；构造直接抛错 —— 纯 Node 没有渲染进程可截图 |
 *
 * `isPackaged` 恒 `false` 这条尤其重要：`plugin-command-handlers.ts` 里
 * `getBundledAgentTemplatesDir()` 的打包分支要用 `process.resourcesPath`，
 * 而纯 Node 下它是 `undefined`，`path.join(undefined, ...)` 会直接抛 TypeError。
 * 走 dev 分支（`app.getAppPath()`）则落到一个「路径不存在」——模板目录本仓也没有，
 * 由调用方的 `existsSync` 正常兜底。
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

/**
 * 向上最多 6 层找一个含 `resources/` 的目录，作为「应用根」。
 *
 * 两种布局都要能命中：
 * - dev：入口是 `src/sidecar/dist/runtime.mjs` → 上溯到仓库根（那里有 `resources/`）
 * - 打包：入口是 `<安装目录>/resources/sidecar/runtime.mjs` → 上溯到 `<安装目录>`
 *
 * 不用 `import.meta.url`：这段代码会被 esbuild 打进 `dist/runtime.mjs`，
 * 编译期的文件位置和运行期的布局不是一回事。
 */
function resolveAppRoot(): string {
  const entry = process.argv[1]
  let dir = entry ? path.dirname(path.resolve(entry)) : process.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, 'resources'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

export const app = {
  /** 恒 `false`：本仓没有 Electron 打包形态，理由见文件头注释。 */
  isPackaged: false,

  getAppPath(): string {
    return resolveAppRoot()
  }
}

/**
 * 空的 IPC 注册表。
 *
 * `channel-handler-utils.ts` 的 `registerChannelMessagePackHandler` 会调 `ipcMain.handle`，
 * 但 sidecar 的真实方法表是 `src/sidecar/main.mjs` 里的 `handlers` 对象 —— 这里注册等于
 * 挂在一个没人读的字典上，所以**什么都不做**才是对的。
 *
 * 之所以不抛错：`registerChannelHandlers()` 是整套渠道 handler 的注册入口，
 * 在 sidecar 里顺路调一次不该把进程炸掉。真出问题的是「调用方以为注册成功了」，
 * 那属于调用方的判断错误，不是这层该替他处理的。
 */
export const ipcMain = {
  handle(_channel: string, _listener: (...args: any[]) => any): void {},
  handleOnce(_channel: string, _listener: (...args: any[]) => any): void {},
  on(_channel: string, _listener: (...args: any[]) => any): void {},
  once(_channel: string, _listener: (...args: any[]) => any): void {},
  removeHandler(_channel: string): void {},
  removeAllListeners(_channel?: string): void {}
}

/** `window-ipc.ts` 调用点实际用到的窗口形状。 */
export interface HostWebContents {
  isDestroyed(): boolean
  mainFrame?: { isDestroyed(): boolean }
  /**
   * `ArrayBufferLike` 而不是 `ArrayBuffer`：渲染层传过来的可能是
   * `SharedArrayBuffer`（`window-ipc.ts:33` 的实参类型），Electron 本身也接受。
   */
  postMessage(channel: string, payload: ArrayBufferLike): void
}

export interface HostWindow {
  isDestroyed(): boolean
  webContents: HostWebContents
}

/** `qr-page-capture.ts` 用到的 `webContents` 扩展面。 */
export interface HostWebContentsDetailed extends HostWebContents {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  capturePage(rect?: unknown): Promise<HostNativeImage>
}

/** `capturePage()` 返回的 `NativeImage` 的最小面。 */
export interface HostNativeImage {
  isEmpty(): boolean
  toPNG(): Buffer
}

/** `new BrowserWindow(...)` 的构造选项（只留 `qr-page-capture.ts` 实际传的字段）。 */
export interface BrowserWindowOptions {
  show?: boolean
  width?: number
  height?: number
  autoHideMenuBar?: boolean
  webPreferences?: Record<string, unknown>
}

/**
 * 假的 `BrowserWindow`。
 *
 * - `getAllWindows()` 恒返回空数组：sidecar 里没有窗口，广播自然是空操作。
 * - 构造时抛错：唯一用法是微信扫码登录（`qr-page-capture.ts`）用
 *   `capturePage()` 截图，**纯 Node 没有浏览器进程**，这件事在 sidecar 里
 *   从根上做不到 —— 不是少几个 shim 的问题。
 *
 * 构造时才抛、而不是 import 时抛，是因为 `channel-weixin-handlers.ts` 会静态
 * import 这个模块；import 阶段就炸会把 `plugin:weixin:send-image` 这类
 * **不需要浏览器**的功能一起废掉。
 */
export class BrowserWindow {
  static getAllWindows(): HostWindow[] {
    return []
  }

  /**
   * 成员只做类型声明（`declare`），不会生成任何运行期字段 —— 构造时已经抛错，
   * 这些成员永远不可达。留着是为了让 `qr-page-capture.ts` 的类型检查通过。
   */
  declare webContents: HostWebContentsDetailed

  constructor(_options?: BrowserWindowOptions) {
    throw new Error(
      'sidecar 里没有 Electron BrowserWindow，无法截取页面（微信扫码登录缺口，见 T-160）'
    )
  }

  loadURL(_url: string): Promise<void> {
    return Promise.reject(new Error('sidecar 里没有 BrowserWindow'))
  }

  isDestroyed(): boolean {
    return true
  }

  destroy(): void {}
}

export default { app, ipcMain, BrowserWindow }
