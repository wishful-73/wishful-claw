/*
 * T-459 回归：插件更新判定。
 *
 * 钉四件事：
 *   1. `spec → 包名` 认得 scoped 包与带版本后缀两种写法；
 *   2. 版本比较：普通段、缺段、预发布；
 *   3. 只有 `registry` 来源去查最新版，其它来源如实回 `unknown`；
 *   4. 查失败回 `error` 而不是抛异常（面板要能照着说一句话）；
 *   5. 更新的 spec 要收成裸包名，否则「更新」会把旧版本再装一遍。
 */

import assert from 'node:assert/strict'

import {
  checkExtensionUpdate,
  compareVersions,
  decideUpdate,
  packageNameOfSpec,
  updateSpecOf
} from '../../src/renderer/src/lib/extensions/update-check'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

// ── 1. spec → 包名 ──────────────────────────────────────────────────
eq(packageNameOfSpec('dshmarket@1.73.23'), 'dshmarket', '普通包去版本')
eq(packageNameOfSpec('dshmarket'), 'dshmarket', '不带版本原样')
eq(packageNameOfSpec('@scope/name@1.0.0'), '@scope/name', 'scoped 包去版本')
eq(packageNameOfSpec('@scope/name'), '@scope/name', 'scoped 包不带版本')
eq(packageNameOfSpec('  dshmarket@2.0.0  '), 'dshmarket', '前后空白不影响')
eq(packageNameOfSpec(''), '', '空字符串不炸')

// ── 2. 版本比较 ─────────────────────────────────────────────────────
eq(compareVersions('1.31.0', '1.30.1'), 1, '1.31 > 1.30')
eq(compareVersions('1.30.1', '1.31.0'), -1, '反过来说话')
eq(compareVersions('1.2', '1.2.0'), 0, '缺段按 0 补')
eq(compareVersions('v2.0.0', '2.0.0'), 0, 'v 前缀不算差异')
eq(compareVersions('1.0.0', '1.0.0-beta'), 1, '正式版 > 同号预发布')
eq(compareVersions('1.0.0-beta', '1.0.0'), -1, '预发布 < 同号正式版')
eq(compareVersions('1.0.0+build.7', '1.0.0'), 0, 'build 元数据不参与')

// ── 3. decideUpdate ─────────────────────────────────────────────────
{
  const newer = decideUpdate('1.30.1', '1.31.0')
  eq(newer.status, 'update-available', '上游更新')
  eq(newer.latest, '1.31.0', '带上最新版号')

  eq(decideUpdate('1.31.0', '1.31.0').status, 'up-to-date', '同版本不提示更新')
  eq(decideUpdate('1.31.0', '1.30.0').status, 'up-to-date', '本机更高也不降级')
  eq(decideUpdate('1.0.0', '').status, 'unknown', '上游没版本号 → unknown')
}

// ── 4. 来源门禁：只有 registry 才联网 ───────────────────────────────
async function run(): Promise<void> {
  let fetched = 0
  const deps = {
    fetchLatest: async (spec: string): Promise<string> => {
      fetched++
      eq(spec, 'dshmarket', '查的是裸包名')
      return '1.74.0'
    }
  }

  const available = await checkExtensionUpdate({ kind: 'registry', spec: 'dshmarket@1.73.23' }, '1.73.23', deps)
  eq(available.status, 'update-available', 'registry 来源能查到新版')
  eq(fetched, 1, '只查一次')

  const git = await checkExtensionUpdate({ kind: 'git', spec: 'https://github.com/a/b' }, '0.1.0', deps)
  eq(git.status, 'unknown', 'git 来源不查')
  const path = await checkExtensionUpdate({ kind: 'path', spec: 'D:/x' }, '0.1.0', deps)
  eq(path.status, 'unknown', '目录来源不查')
  const none = await checkExtensionUpdate(undefined, '0.1.0', deps)
  eq(none.status, 'unknown', '没有来源字段不查')
  eq(fetched, 1, '这三种都没触发网络')

  const broken = await checkExtensionUpdate({ kind: 'registry', spec: 'x@1.0.0' }, '1.0.0', {
    fetchLatest: async () => {
      throw new Error('net down')
    }
  })
  eq(broken.status, 'error', '查失败回 error')
  eq(broken.reason, 'net down', '原因原样带出')

  const noVersion = await checkExtensionUpdate({ kind: 'registry', spec: 'x' }, '  ', deps)
  eq(noVersion.status, 'unknown', '本机无版本号不比较')

  // ── 5. 更新用的 spec ──────────────────────────────────────────────
  eq(updateSpecOf({ kind: 'registry', spec: 'dshmarket@1.73.23' }), 'dshmarket', 'registry 收成裸包名')
  eq(
    updateSpecOf({ kind: 'git', spec: 'https://github.com/a/b.git' }),
    'https://github.com/a/b.git',
    '其它来源原样'
  )

  console.log(`update-check: ${checks} 项检查通过`)
}

void run()
