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
 *   `desktopPnpm.runPlugin(args, cwd, signal)` → `{ exitCode, timedOut, stdout, stderr, cancelled }`
 *   `desktopPnpm.list()`
 *
 * 关键的一点：`runPlugin` 的形状**正好就是** `install-runner` 的形状，
 * 所以市场点「安装」不会另起一条安装流水线 —— 它落在我们自己的那条上。
 * 市场画脸，我们干活。
 *
 * 不做（T-426 §五）：`pluginManager`（那是官方 Electron 的分支，不冒充）、
 * `runExternalMarketPluginInstall`（Anywhere Labs 的私有边界）、`settings`（可选）。
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'

import { resolveDataPath } from '../lib/data-dir'
import { logInfo } from '../lib/logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { cancelInstall, startInstall, type InstallDeps } from './install-runner'

/** 上游要的返回值。`timedOut` 我们暂时恒为 false —— install-runner 没有超时概念，不编。 */
export interface DesktopPnpmRunResult {
  exitCode: number
  timedOut: boolean
  stdout: string
  stderr: string
  cancelled: boolean
}

export interface DesktopProfilesService {
  current: { name: string; dir: string }
}

export interface DesktopPnpmService {
  runPlugin: (args: readonly string[], cwd?: string, signal?: AbortSignal) => Promise<DesktopPnpmRunResult>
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

function failed(reason: string, stdout: string[] = [], stderr: string[] = []): DesktopPnpmRunResult {
  return {
    exitCode: 1,
    timedOut: false,
    stdout: stdout.join('\n'),
    stderr: [...stderr, reason].join('\n'),
    cancelled: false
  }
}

/**
 * `runPlugin` 的实现。
 *
 * 参数形状来自市场的安装按钮：`['add', '<spec>']`（spec 是包名 / `github:owner/repo` / tarball 路径）。
 * 我们只认「要装什么」，其余 pnpm 开关（`-D` / `--save-dev` 之类）由 `install-spec` 归一化后忽略。
 */
export function createDesktopPnpm(options: DesktopPnpmOptions = {}): DesktopPnpmService {
  const spawnImpl = options.spawn ?? spawn
  const rootDir = options.extensionsRootDir ?? desktopProfileDir
  const emit = options.emit ?? safeSendMessagePackToAllWindows
  return {
    async runPlugin(args, _cwd, signal) {
      const argv = Array.isArray(args) ? args.map((value) => String(value)) : []
      const verbIndex = argv.findIndex((value) => !value.startsWith('-'))
      const verb = verbIndex >= 0 ? argv[verbIndex] : ''
      const spec =
        verbIndex >= 0 ? argv.slice(verbIndex + 1).find((value) => !value.startsWith('-') && value.length > 0) : undefined

      if (REMOVE_VERBS.has(verb)) {
        return failed('卸载还没接到安装器：请到「设置 → 插件」里停用或删除。')
      }
      if (!ADD_VERBS.has(verb) || !spec) {
        return failed(`不认识的 desktopPnpm 参数：${argv.join(' ') || '(空)'}`)
      }

      requestSeq += 1
      const requestId = `dshmarket-${String(requestSeq)}`
      const stdout: string[] = []
      const stderr: string[] = []

      // 复用 install-runner 的广播通道：市场进度页读的是我们这里攒下来的 stdout，
      // 窗口那侧的「扩展中心」也照旧能看到同一份逐行日志（不抢它的消息）。
      const deps: InstallDeps = {
        spawn: spawnImpl,
        emit: (channel, payload) => {
          if (channel === 'extension:install-log') {
            const line = payload as { stream?: unknown; text?: unknown } | null
            const text = typeof line?.text === 'string' ? line.text : ''
            if (text) {
              if (line?.stream === 'stderr') stderr.push(text)
              else stdout.push(text)
            }
          }
          emit(channel, payload)
        },
        extensionsRootDir: rootDir,
        now: () => Date.now()
      }

      // 市场的「取消」按钮传的是 AbortSignal —— 必须真传到底（判据 5），否则 npm 还在写盘。
      const onAbort = (): void => {
        const result = cancelInstall(requestId)
        logInfo('ipc', `desktopPnpm 取消 ${requestId}：${result.status}`)
      }
      signal?.addEventListener('abort', onAbort)

      try {
        const progress = await startInstall(requestId, spec, deps)
        logInfo('ipc', `desktopPnpm ${requestId} ${spec} → ${progress.phase}`)
        if (progress.phase === 'cancelled') {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: stdout.join('\n'),
            stderr: stderr.join('\n'),
            cancelled: true
          }
        }
        if (progress.phase !== 'done') {
          // 绝不把异常穿透给市场：所有失败都折成 exitCode + 可读 stderr（判据 6）。
          return failed(progress.error ?? progress.note ?? `安装停在 ${progress.phase}`, stdout, stderr)
        }
        return { exitCode: 0, timedOut: false, stdout: stdout.join('\n'), stderr: stderr.join('\n'), cancelled: false }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo('ipc', `desktopPnpm ${requestId} 抛了：${message}`)
        return failed(message, stdout, stderr)
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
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
