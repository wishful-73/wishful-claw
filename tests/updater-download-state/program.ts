/*
 * 需求 #15 回归：应用内更新链的两个本仓独有缺陷。
 *
 * 1. 更新事件不得进入 MessagePack 名单 —— 壳侧 updater 发裸 JSON，渲染层用
 *    window.api.on 裸名订阅；进名单会把订阅名改成 :msgpack，进度永远不刷新。
 * 2. 下载 / 安装进行中，重查或巡检不得把相位拉回 available —— 否则后台下载中
 *    重新打开弹窗会重新看到「开始下载」，像进度被重置。
 */

import assert from 'node:assert/strict'

import type {
  RendererUpdateState,
  UpdateAvailablePayload,
  UpdateCheckResult
} from '../../src/shared/updater/types'
import {
  applyUpdateAvailable,
  applyUpdateCheckResult,
  isUpdateInProgress
} from '../../src/renderer/src/components/updater/update-state'
import { shouldUseMessagePackEvent } from '../../src/renderer/src/lib/ipc/messagepack-channel-routing'

let checks = 0

function ok(condition: unknown, message: string): void {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.deepStrictEqual(actual, expected, message)
}

function state(overrides: Partial<RendererUpdateState> = {}): RendererUpdateState {
  return {
    phase: 'idle',
    currentVersion: '2.14.0',
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: '',
    operationId: 0,
    expectedVersion: null,
    error: null,
    percent: null,
    transferred: null,
    total: null,
    bytesPerSecond: null,
    elapsedMs: null,
    declaredInstallerSize: null,
    distribution: 'installer',
    supportsAutoInstall: true,
    releaseUrl: 'https://wishful-claw.work/downloads',
    ...overrides
  }
}

const AVAILABLE: UpdateAvailablePayload = {
  currentVersion: '2.14.0',
  newVersion: '2.15.0',
  releaseNotes: '- 修复更新进度不刷新',
  distribution: 'installer',
  supportsAutoInstall: true,
  releaseUrl: 'https://wishful-claw.work/downloads'
}

const CHECK_AVAILABLE: Extract<UpdateCheckResult, { success: true }> = {
  success: true,
  available: true,
  currentVersion: '2.14.0',
  latestVersion: '2.15.0',
  skipped: false,
  distribution: 'installer',
  supportsAutoInstall: true,
  releaseUrl: 'https://wishful-claw.work/downloads'
}

// ── 1. 更新事件必须保持裸 JSON 通道 ──────────────────────────────────
for (const name of [
  'update:available',
  'update:download-progress',
  'update:downloaded',
  'update:error'
]) {
  ok(!shouldUseMessagePackEvent(name), `${name} 不能在 MessagePack 事件名单里`)
}

// ── 2. 下载中收到 update:available / 重查结果不得回退相位与进度 ──────
const downloading = state({
  phase: 'downloading',
  availableVersion: '2.15.0',
  operationId: 1,
  percent: 37,
  transferred: 370,
  total: 1000,
  bytesPerSecond: 2048,
  elapsedMs: 1200
})

const afterAvailable = applyUpdateAvailable(downloading, AVAILABLE)
eq(afterAvailable.phase, 'downloading', '下载中收到 update:available 必须保持 downloading')
eq(afterAvailable.percent, 37, '下载进度不能被清掉')
eq(afterAvailable.transferred, 370, '已传输字节不能被清掉')

const afterCheck = applyUpdateCheckResult(downloading, CHECK_AVAILABLE)
eq(afterCheck.phase, 'downloading', '下载中重查结果必须保持 downloading')
eq(afterCheck.percent, 37, '下载中重查结果不能清进度')
eq(afterCheck.operationId, 1, '下载任务 operationId 不能被改掉')

// ── 3. 安装中同理 ────────────────────────────────────────────────────
const installing = state({ phase: 'installing', downloadedVersion: '2.15.0' })
ok(isUpdateInProgress('installing'), 'installing 属于进行中阶段')
eq(applyUpdateAvailable(installing, AVAILABLE).phase, 'installing', '安装中保持 installing')
eq(applyUpdateCheckResult(installing, CHECK_AVAILABLE).phase, 'installing', '安装中保持 installing')

// ── 4. 已下载同一版本时，巡检广播与重查都不能退回 available ──────────
const downloaded = state({
  phase: 'downloaded',
  availableVersion: '2.15.0',
  downloadedVersion: '2.15.0',
  percent: 100
})
eq(
  applyUpdateAvailable(downloaded, AVAILABLE).phase,
  'downloaded',
  '已下好同一版本时 update:available 不能退回 available'
)
eq(
  applyUpdateCheckResult(downloaded, CHECK_AVAILABLE).phase,
  'downloaded',
  '已下好同一版本时重查结果必须保持 downloaded'
)

// ── 5. 正常路径仍然能进入 available ──────────────────────────────────
eq(applyUpdateAvailable(state(), AVAILABLE).phase, 'available', '空闲时发现新版进入 available')
eq(applyUpdateCheckResult(state(), CHECK_AVAILABLE).phase, 'available', '空闲时重查发现新版进入 available')

console.log(`updater download state checks passed: ${checks}`)
