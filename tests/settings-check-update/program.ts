/*
 * 需求 #13 回归：设置页「检查更新」拿到结果之后该做什么。
 *
 * 钉三件事：
 *   1. 失败 → 报错（不能静默）；
 *   2. 没有新版本 → 报「已是最新」（不能静默）；
 *   3. **发现新版本 → 必须打开更新弹窗** —— 这正是 2.0.18 上「点了没反应」的断点：
 *      旧实现只处理前两种，`available === true` 时什么都不做，而 `App` 那条自动弹窗
 *      又被 `silentAnnounce` 挡住，于是界面一片安静。
 *   4. 拿不到 context 时要退回一条可见提示，不能一声不响。
 */

import assert from 'node:assert/strict'

import { decideCheckOutcome } from '../../src/renderer/src/components/settings/check-update-outcome'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  // 结果是对象，必须用深度比较 —— `strictEqual` 比的是引用，恒不相等。
  assert.deepStrictEqual(actual, expected, message)
}

// ── 1. 失败 ──────────────────────────────────────────────────────────
eq(
  decideCheckOutcome({ success: false, error: '连不上更新服务器' }, true),
  { kind: 'error', message: '连不上更新服务器' },
  '失败要把原因原样报出来'
)

// ── 2. 没有更新 ──────────────────────────────────────────────────────
eq(
  decideCheckOutcome(
    {
      success: true,
      available: false,
      currentVersion: '2.1.1',
      latestVersion: null,
      skipped: false,
      distribution: 'installer',
      supportsAutoInstall: true,
      releaseUrl: ''
    },
    true
  ),
  { kind: 'up-to-date' },
  '没有新版本要报「已是最新」'
)

// ── 3. 有更新：必须开弹窗（本需求的正题）─────────────────────────────
eq(
  decideCheckOutcome(
    {
      success: true,
      available: true,
      currentVersion: '2.0.18',
      latestVersion: '2.1.1',
      skipped: false,
      distribution: 'installer',
      supportsAutoInstall: true,
      releaseUrl: 'https://wishful-claw.work/downloads'
    },
    true
  ),
  { kind: 'open-dialog' },
  '发现新版本必须打开更新弹窗 —— 以前这里什么都不做，用户看着像点了没反应'
)

// ── 4. 有更新但拿不到 context：退回可见提示，仍然不能静默 ─────────────
eq(
  decideCheckOutcome(
    {
      success: true,
      available: true,
      currentVersion: '2.0.18',
      latestVersion: '2.1.1',
      skipped: false,
      distribution: 'installer',
      supportsAutoInstall: true,
      releaseUrl: ''
    },
    false
  ),
  { kind: 'announce', version: '2.1.1' },
  '没有 context 也要告诉用户有新版本'
)

// 有更新且没有 context、且远端没给版本号：版本号退化成空串，但分支必须仍是 announce。
eq(
  decideCheckOutcome(
    {
      success: true,
      available: true,
      currentVersion: '2.0.18',
      latestVersion: null,
      skipped: false,
      distribution: 'installer',
      supportsAutoInstall: true,
      releaseUrl: ''
    },
    false
  ),
  { kind: 'announce', version: '' },
  '版本号缺失也不能静默'
)

console.log(`settings check-update outcome checks passed: ${checks}`)
