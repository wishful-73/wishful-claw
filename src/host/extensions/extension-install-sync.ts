/*
 * T-481 刀 2：装 → 启用 → 重载，一次到底。
 *
 * 为什么要单独一层：`install-from-spec` 是「人点的」—— 只受理、不等到底（T-389 的取舍，
 * npm 装几分钟，挂住 IPC 会让刷新与取消排队）。agent 不一样：它必须拿到终态才知道下一步，
 * 而且它要的不只是「装好了」，是「现在能用了」—— 装完不启用等于没装（T-457 口径：
 * `extensions.json` 里显式 `enabled: true` 才算启用），不重载则 host 半与工具要等重启。
 *
 * 所以编排三件事，各自**独立报错**：装失败就没得启用；启用失败仍可重载（诊断要有用）；
 * 重载失败不影响已经落盘的启用状态。三条都试过再一次性回话，不半路抛。
 *
 * 逻辑放在这里而不是 handler 里，是为了能测 —— handler 一 import 就拖进 `window-ipc`
 * 与整个 host，node 下跑不起来，于是「单元」永远只有集成测试一条路。这里只认
 * 四个注入进来的能力，`tests/extension-install-sync` 全用假的走一遍。
 */

import type { InstallProgress } from './install-runner'

/** 编排要用到的四件外部能力。做成参数是为了测试能换掉，生产由 handler 绑真实现。 */
export interface InstallSyncDeps {
  startInstall(requestId: string, spec: string): Promise<InstallProgress>
  setExtensionEnabled(id: string, enabled: boolean): void
  reload(id: string): Promise<Array<{ name: string }>>
  newRequestId(): string
}

/** 安装终态 + 启用/重载的处置结果。缺哪一截都要能看出来是哪一截。 */
export interface InstallSyncResult extends InstallProgress {
  enabled: boolean
  enableError?: string
  reloaded: boolean
  reloadError?: string
  /** 重载后该插件暴露的工具名。agent 拿它判断「我要的能力现在在不在」。 */
  tools: string[]
}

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

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 入参：`{ spec | path | npm | repo }` 四选一（同一套 spec 归一化，判定只在 `install-spec.ts`），
 * `enable` 默认 true —— 它是给 agent 用的，「装了但没启用」几乎不会是它想要的结果。
 * 想只放进来不启用就显式传 `enable: false`。
 */
export async function runInstallSync(params: unknown, deps: InstallSyncDeps): Promise<InstallSyncResult> {
  const record = asRecord(params)
  const requestId = readString(record, 'requestId') || deps.newRequestId()
  const spec = readString(record, 'spec', 'path', 'npm', 'repo')
  if (spec === '') {
    return {
      requestId,
      extensionId: '',
      spec: '',
      phase: 'failed',
      note: '没给要装什么',
      error: 'spec / path / npm / repo 四个键都是空的',
      enabled: false,
      reloaded: false,
      tools: []
    }
  }

  let result: InstallProgress
  try {
    result = await deps.startInstall(requestId, spec)
  } catch (error) {
    // startInstall 自己把可预见的错收成 failed 了；抛出来说明是意外，也得变成一句人话。
    return {
      requestId,
      extensionId: '',
      spec,
      phase: 'failed',
      note: '安装过程异常退出',
      error: message(error),
      enabled: false,
      reloaded: false,
      tools: []
    }
  }

  // 没装上就没有后面两步 —— 但 shape 保持一致，调用方不必分支判键存在。
  if (result.phase !== 'done' || result.extensionId === '') {
    return { ...result, enabled: false, reloaded: false, tools: [] }
  }

  const id = result.extensionId

  let enabled = false
  let enableError: string | undefined
  if (record.enable !== false) {
    try {
      deps.setExtensionEnabled(id, true)
      enabled = true
    } catch (error) {
      // 读不出 / 写不进 extensions.json 之类 —— 装是装上了，但没启用，必须说清为什么。
      enableError = message(error)
    }
  }

  let reloaded = false
  let reloadError: string | undefined
  let tools: string[] = []
  try {
    tools = (await deps.reload(id)).map((tool) => tool.name)
    reloaded = true
  } catch (error) {
    reloadError = message(error)
  }

  return {
    ...result,
    enabled,
    ...(enableError === undefined ? {} : { enableError }),
    reloaded,
    ...(reloadError === undefined ? {} : { reloadError }),
    tools
  }
}
