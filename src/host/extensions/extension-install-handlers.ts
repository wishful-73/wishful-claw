/*
 * 安装流水线的方法表 —— T-389 刀 2 的入口。
 *
 * 三条，键用斜杠风格（`extension-js/install-from-spec`），与 `extension-js/list-tools` 同一域：
 * `src/tauri/src/channel/extension_js.rs` 按 `extension-js:` 前缀整域转发给 sidecar，
 * 所以这里加方法**不需要改 Rust**（那个文件第 14 行的注释早就预见了「加第 4 条」）。
 *
 * 不塞进 `extension-js-handlers.ts` 的原因：那个文件管的是「插件运行时」（list / call / reload），
 * 这个管的是「把插件放进来」。两件事的生命周期不同，混在一起会让那个文件先撞 500 行门禁。
 */

import { randomUUID } from 'node:crypto'

import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { activeInstallCount, cancelInstall, startInstall } from './install-runner'
import { setExtensionEnabled } from './extension-enablement'
import { runInstallSync } from './extension-install-sync'
import { reload } from './extension-runtime-query'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export const extensionInstallHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  /**
   * 装一个插件。
   *
   * 入参两种写法：`{ spec }` 或市场条目给的 `{ npm }` / `{ repo }`。
   * 归一化后统一交给 `parseInstallSpec` —— 判定只有一处（T-389 刀 1）。
   *
   * **不等到底**：npm 装一个带依赖的插件要几分钟，把一条 IPC 挂那么久会占住通道，
   * 前端刷新列表、取消都得排在它后面。所以这里只负责「受理」，进度与终态全走
   * `extension:install-progress` 广播（渲染端按 `requestId` 过滤）。
   * 代价是返回的 value 不能当结果用 —— 它只说「已开始」，成败看广播。
   */
  'extension-js/install-from-spec': async (params) => {
    const record = asRecord(params)
    const spec = readString(record, 'spec', 'npm', 'repo')
    const requestId = readString(record, 'requestId') || randomUUID()
    if (spec === '') {
      return {
        requestId,
        extensionId: '',
        spec: '',
        phase: 'failed',
        note: '没给要装什么',
        error: 'spec / npm / repo 三个键都是空的'
      }
    }
    void startInstall(requestId, spec).catch((error: unknown) => {
      // startInstall 自己把能预见的错都收成 failed 了；走到这儿说明是意外，也得让用户看到。
      const message = error instanceof Error ? error.message : String(error)
      safeSendMessagePackToAllWindows('extension:install-progress', {
        requestId,
        extensionId: '',
        spec,
        phase: 'failed',
        note: '安装过程异常退出',
        error: message
      })
    })
    return { requestId, spec, phase: 'installing' }
  },

  /** 取消一次安装。三种结果原样回：`cancelled` / `too-late` / `not-running`。 */
  'extension-js/install-cancel': async (params) => {
    const requestId = readString(asRecord(params), 'requestId')
    if (requestId === '') return { status: 'not-running' }
    return cancelInstall(requestId)
  },

  /** 有几个安装正在跑 —— 面板不用自己数，`sidecar/activity` 也可复用同一口径。 */
  'extension-js/install-active': async () => ({ count: activeInstallCount() }),

  /**
   * T-481：同一套安装流水线的「等到底」版本 —— **给 agent 用的**。
   *
   * `install-from-spec` 只受理不回话（T-389 的取舍：npm 装几分钟，占住 IPC 会让刷新与取消排队）。
   * 人不需要等，agent 需要：它得拿到终态才知道下一步干什么。所以这里 `await startInstall(...)`
   * —— 终态本来就是那个 Promise 的返回值（`install-runner.ts:237`），没必要另造一套轮询。
   *
   * 三道动作按顺序，各自**独立报错**，一个失败不影响后面的诊断：
   * 1. 装（预检不过、npm 报错 —— 原样回 `phase: 'failed'` 与 `note` / `error`）；
   * 2. 启用（`extensions.json` 显式 `enabled: true`，T-457 口径：不写就不算启用）；
   * 3. 重载（让 host 半与工具立刻可用，不必重启壳）。
   *
   * 入参：`{ spec | path }` 二选一，`enable` 默认 true。
   */
  'extension-js/install-sync': async (params) =>
    // 编排本身在 `extension-install-sync.ts`（可测）；这里只把真实现绑进去。
    // 入参：`{ spec | path | npm | repo }` 二选一，`enable` 默认 true。
    runInstallSync(params, { startInstall, setExtensionEnabled, reload, newRequestId: randomUUID })
}
