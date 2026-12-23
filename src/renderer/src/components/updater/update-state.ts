import type {
  RendererUpdateState,
  UpdateAvailablePayload,
  UpdateCheckResult
} from '@shared/updater/types'

type UpdateCheckSuccess = Extract<UpdateCheckResult, { success: true }>

/**
 * 下载 / 安装阶段由壳侧任务推进：普通重查不得把界面拉回 `available`。
 * 否则后台下载中重新打开弹窗，用户会重新看到「开始下载」，像是进度被重置。
 */
export function isUpdateInProgress(phase: RendererUpdateState['phase']): boolean {
  return phase === 'downloading' || phase === 'installing'
}

/** 把一次 `update:available` 广播并入当前状态，进行中 / 已下好同版本时保持原状。 */
export function applyUpdateAvailable(
  previous: RendererUpdateState,
  payload: UpdateAvailablePayload
): RendererUpdateState {
  if (isUpdateInProgress(previous.phase)) return previous
  if (previous.phase === 'downloaded' && previous.downloadedVersion === payload.newVersion) {
    return previous
  }
  return {
    ...previous,
    phase: 'available',
    currentVersion: payload.currentVersion,
    availableVersion: payload.newVersion,
    downloadedVersion:
      previous.downloadedVersion === payload.newVersion ? previous.downloadedVersion : null,
    expectedVersion: null,
    releaseNotes: payload.releaseNotes,
    distribution: payload.distribution,
    supportsAutoInstall: payload.supportsAutoInstall,
    releaseUrl: payload.releaseUrl,
    error: null
  }
}

/** 把一次 `update:check` 结果并入当前状态；进行中同样保持原状。 */
export function applyUpdateCheckResult(
  previous: RendererUpdateState,
  result: UpdateCheckSuccess
): RendererUpdateState {
  if (isUpdateInProgress(previous.phase)) return previous
  // 已经下载好的那个包仍然是最新版本 ⇒ 停在「等安装」，别退回「发现新版本」：
  // 那会让用户手上那个下好的包看起来不存在了，只能重下一遍。
  const downloadedIsLatest =
    previous.downloadedVersion !== null && previous.downloadedVersion === result.latestVersion
  return {
    ...previous,
    phase: downloadedIsLatest ? 'downloaded' : result.available ? 'available' : 'idle',
    currentVersion: result.currentVersion,
    availableVersion: result.available ? result.latestVersion : null,
    distribution: result.distribution,
    supportsAutoInstall: result.supportsAutoInstall,
    releaseUrl: result.releaseUrl,
    error: null
  }
}
