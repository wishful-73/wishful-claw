/*
 * T-426：dsh 官方给第三方壳留的那道门 —— `desktopProfiles` + `desktopPnpm`。
 *
 * 为什么非接不可（`dshmarket@1.73.23` 的 `index.js:242-436` 原文）：
 *
 *   > A third-party shell announces itself through `desktopProfiles`, and this whole block
 *   > runs only when that service is absent, so this never takes a third-party shell's profile.
 *
 * 三条分支：官方 Electron → `pluginManager`；普通 dsh → `dsh plugin` CLI；
 * **第三方壳（我们）→ `desktopPnpm` + `current.dir`**。不接就等于掉进 CLI 分支去调
 * 我们不存在的 `dsh` 命令 —— 这是上游给非官方壳的唯一受支持路径。
 *
 * 契约面只有四个成员（拆包实测）：
 *   `desktopProfiles.current`      `{ name, dir }`，`dir` 必须绝对路径
 *   `desktopProfiles.pluginActivation`  可选，不给则上游按 `hostReplayWaitMs: 8000` 等我们重放
 *   `desktopPnpm.runPlugin(args, cwd, signal)` → **句柄**（不是 Promise，见下）
 *   `desktopPnpm.list()`
 *
 * ## T-437：`runPlugin` 返回的是「句柄」，不是「结果」
 *
 * 市场 1.73.23 的 `createDesktopPluginRuntime`（`lib/dsh-cli.js:1270` 起）这样用它：
 *
 *     handle = service.runPlugin(args, invokingDir, abort.signal)   // 同步拿句柄
 *     handle.stdout.on('data', …); handle.stderr.on('data', …)     // 接流，边跑边画进度
 *     const outcome = await handle.done                            // { exitCode, signal }
 *     handle.cancel()                                              // 用户点取消
 *
 * 我们原先按 `install-runner` 的「结果」形状实现（`async runPlugin → Promise<{ exitCode, stdout: string }>`），
 * 于是 `handle` 是个 Promise：`handle.stdout` 是 `undefined`，`undefined.on(...)` 直接炸，
 * 市场只能把它吞成一句 `route error: Cannot read properties of undefined (reading 'on')` ——
 * 用户看到的就是「点了安装，弹一个报错」。
 * 结果形状是对的，包错了：现在同步返回句柄，`done` 里兑现原来的 exitCode。
 *
 * 关键的一点：`runPlugin` 的**流水线**仍然是 `install-runner`，市场点「安装」不会另起一条。
 * 市场画脸，我们干活。
 *
 * 不做（T-426 §五）：`pluginManager`（那是官方 Electron 的分支，不冒充）、
 * `runExternalMarketPluginInstall`（Anywhere Labs 的私有边界）、`settings`（可选）。
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { PassThrough, type Readable } from 'node:stream'

import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { cancelInstall, startInstall, type InstallDeps } from './install-runner'

/** 内部用（流水线自己的结果形状）。市场拿到的是下面的句柄。 */
export interface DesktopPnpmRunResult {
  exitCode: number
  timedOut: boolean
  stdout: string
  stderr: string
  cancelled: boolean
}

/** 市场只要这两个字段（`DesktopPnpmHandleLike.done`），多给也算，但不编。 */
export interface DesktopPnpmDone {
  exitCode: number | null
  signal: NodeJS.Signals | null
}

/**
 * 一条在跑的包操作。字段名与市场 `DesktopPnpmHandleLike` 逐个对得上：
 * `stdout` / `stderr` 要能 `.on('data')` 与 `.off('data')`，`done` 要能 await，`cancel` 要真能杀进程树。
 */
export interface DesktopPnpmHandle {
  readonly stdout: Readable
  readonly stderr: Readable
  readonly done: Promise<DesktopPnpmDone>
  cancel: () => void
}

export interface DesktopProfilesService {
  current: { name: string; dir: string }
}

export interface DesktopPnpmService {
  /** 同步返回句柄：市场先接流、再 await `done`、中间可以 `cancel()`。 */
  runPlugin: (args: readonly string[], cwd?: string, signal?: AbortSignal) => DesktopPnpmHandle
  list: () => Promise<string[]>
}

/** 单测注入点。生产一个都不传，全走真实实现。 */
export interface DesktopPnpmOptions {
  /** 假进程（`tests/desktop-pnpm` 用它跑四条路径，真 npm 一次不跑）。 */
  spawn?: typeof spawn
  /** 扩展根目录。不传 = 本实例的数据目录。 */
  extensionsRootDir?: () => string
  /** 广播通道。不传 = 真窗口（单测里没有 Electron，必须能换掉）。 */
  emit?: (channel: string, payload: unknown) => void
}

/**
 * 本壳的 profile 根 = 本实例自己的扩展目录。
 *
 * **绝不指向 `~/.dsh/profiles/*`**：上游那条注释保证它不会去拿别人的 profile，
 * 我们再往官方目录里写就是把两个壳的数据搅在一起（判据 7 就是在钉这条）。
 */
export function desktopProfileDir(): string {
  return resolveDataPath('extensions')
}
export function createDesktopProfiles(rootDir?: () => string): DesktopProfilesService {
  return { current: { name: 'wishful-work', dir: (rootDir ?? desktopProfileDir)() } }
}

/** `add` / `install` 视为装；`remove` / `uninstall` 我们还没有对应的流水线。 */
const ADD_VERBS = new Set(['add', 'i', 'install', 'isntall', 'a'])
const REMOVE_VERBS = new Set(['remove', 'rm', 'uninstall', 'r', 'un'])

let requestSeq = 0

/**
 * `runPlugin` 的实现。
 *
 * 参数形状来自市场的安装按钮：`['add', '<spec>']`（spec 是包名 / `github:owner/repo` / tarball 路径）。
 * 我们只认「要装什么」，其余 pnpm 开关（`-D` / `--save-dev` 之类）由 `install-spec` 归一化后忽略。
 *
 * **同步返回句柄**：市场要先把两个流接上再跑（进度页边跑边画），拿 Promise 就等于没有流。
 * 拒收参数不再“提前返回结果”，而是回一句人话到 `stderr` 并把 `done` 判成 1 —— 市场只看得见句柄。
 */
export function createDesktopPnpm(options: DesktopPnpmOptions = {}): DesktopPnpmService {
  const spawnImpl = options.spawn ?? spawn
  const rootDir = options.extensionsRootDir ?? desktopProfileDir
  const emit = options.emit ?? safeSendMessagePackToAllWindows
  return {
    runPlugin(args, _cwd, signal) {
      const argv = Array.isArray(args) ? args.map((value) => String(value)) : []
      const verbIndex = argv.findIndex((value) => !value.startsWith('-'))
      const verb = verbIndex >= 0 ? argv[verbIndex] : ''
      const spec =
        verbIndex >= 0 ? argv.slice(verbIndex + 1).find((value) => !value.startsWith('-') && value.length > 0) : undefined

      requestSeq += 1
      const requestId = `dshmarket-${String(requestSeq)}`
      // 两条流就是市场进度页的眼睛：不写进去，它只能等 `done`，中间一片空白。
      const out = new PassThrough()
      const err = new PassThrough()

      // 市场的「取消」按钮走 `handle.cancel()`；它传进来的 AbortSignal 也得真传到底（判据 5）。
      const cancel = (): void => {
        const result = cancelInstall(requestId)
        logInfo('ipc', `desktopPnpm 取消 ${requestId}：${result.status}`)
      }
      const onAbort = (): void => {
        cancel()
      }
      signal?.addEventListener('abort', onAbort)

      const done = (async (): Promise<DesktopPnpmDone> => {
        // 所有失败都折成 exitCode + 可读 stderr，绝不把异常穿透给市场（判据 6）。
        const reject = (reason: string): DesktopPnpmDone => {
          err.write(reason.endsWith('\n') ? reason : `${reason}\n`)
          return { exitCode: 1, signal: null }
        }
        if (REMOVE_VERBS.has(verb)) return reject('卸载还没接到安装器：请到「设置 → 插件」里停用或删除。')
        if (!ADD_VERBS.has(verb) || !spec) return reject(`不认识的 desktopPnpm 参数：${argv.join(' ') || '(空)'}`)

        // 复用 install-runner 的广播通道：市场进度页读的是这两条流，
        // 窗口那侧的「扩展中心」也照旧能看到同一份逐行日志（不抢它的消息）。
        const deps: InstallDeps = {
          spawn: spawnImpl,
          emit: (channel, payload) => {
            if (channel === 'extension:install-log') {
              const line = payload as { stream?: unknown; text?: unknown } | null
              const text = typeof line?.text === 'string' ? line.text : ''
              if (text) {
                const stream = line?.stream === 'stderr' ? err : out
                stream.write(text.endsWith('\n') ? text : `${text}\n`)
              }
            }
            emit(channel, payload)
          },
          extensionsRootDir: rootDir,
          now: () => Date.now()
        }

        try {
          const progress = await startInstall(requestId, spec, deps)
          logInfo('ipc', `desktopPnpm ${requestId} ${spec} → ${progress.phase}`)
          // 用户主动取消不算失败：市场自己记了 userCancelled，这里给 0。
          if (progress.phase === 'cancelled') return { exitCode: 0, signal: null }
          if (progress.phase !== 'done') return reject(progress.error ?? progress.note ?? `安装停在 ${progress.phase}`)
          return { exitCode: 0, signal: null }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logInfo('ipc', `desktopPnpm ${requestId} 抛了：${message}`)
          return reject(message)
        } finally {
          signal?.removeEventListener('abort', onAbort)
          // 结束两条流：市场在 `done` 之后就不再读了，没收尾的流会把它挂在那儿。
          out.end()
          err.end()
        }
      })()

      return { stdout: out, stderr: err, done, cancel }
    },

    /** 列已装插件：目录名就是扩展 id（与 `loader.entries()` 同一份真相源）。 */
    async list() {
      const root = rootDir()
      if (!existsSync(root)) return []
      try {
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      } catch {
        // 读不了目录 = 一条都没装，不是错误。
        return []
      }
    }
  }
}
