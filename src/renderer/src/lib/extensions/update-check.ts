/**
 * T-459 刀 2：插件「有没有新版」的判定层。
 *
 * 只回答一个问题，不做安装 —— 装走的是既有安装管线（`install-from-spec`），
 * 市场插件已经把 npm / GitHub 两条装法跑通了，这里再写一套下载器只会两套行为。
 *
 * ## 谁能查、谁不能查
 *
 * | 来源 kind | 查法 |
 * |---|---|
 * | `registry` | 查 npm registry 的 `dist-tags.latest` |
 * | `git` / `tarball` / `path` | **不查**（没有可靠的「最新」定义；目录安装连版本都可能是手改的） |
 * | 无 `source` | **不查**，如实回「来源未知」 |
 *
 * 不猜、不假装「已是最新」：查不了就回 `unknown`，面板照实显示。
 */

import type { ExtensionSource } from '../../../../shared/extension-types'

/** 一次检查的结论。`unknown` 与 `error` 要分开：前者是「这类来源不支持」，后者是「这次没查成」。 */
export interface UpdateCheckResult {
  status: 'update-available' | 'up-to-date' | 'unknown' | 'error'
  /** 本机当前版本。 */
  current: string
  /** 上游最新版本（只有查到了才有）。 */
  latest?: string
  /** 给人看的一句话，`unknown` / `error` 时说明原因。 */
  reason?: string
}

/**
 * registry spec → 包名。
 *
 * `dshmarket@1.73.23` → `dshmarket`；`@scope/name@1.0.0` → `@scope/name`；
 * 不带版本的 `dshmarket` → `dshmarket`。
 */
export function packageNameOfSpec(spec: string): string {
  const text = spec.trim()
  if (text === '') return ''
  if (text.startsWith('@')) {
    const slash = text.indexOf('/')
    if (slash < 0) return text
    const at = text.indexOf('@', slash)
    return at < 0 ? text : text.slice(0, at)
  }
  const at = text.indexOf('@')
  return at < 0 ? text : text.slice(0, at)
}

/**
 * 比版本。返回 1 / 0 / -1。
 *
 * 不是完整的 semver：够用来判断「上游是不是比本机新」。规则：
 * - 按 `.` 切段，数字段比大小，非数字段按字符串比；
 * - 多出来的段，数字比 `0`（`1.2` == `1.2.0`）；
 * - **带预发布后缀的比同号正式版小**（`1.0.0-beta` < `1.0.0`）。
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  const length = Math.max(left.numbers.length, right.numbers.length)
  for (let i = 0; i < length; i += 1) {
    const l = left.numbers[i] ?? 0
    const r = right.numbers[i] ?? 0
    if (l !== r) return l > r ? 1 : -1
  }
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === '') return 1
  if (right.prerelease === '') return -1
  return left.prerelease > right.prerelease ? 1 : -1
}

function parseVersion(version: string): { numbers: number[]; prerelease: string } {
  const text = version.trim().replace(/^v/i, '')
  const plus = text.indexOf('+')
  const withoutBuild = plus < 0 ? text : text.slice(0, plus)
  const dash = withoutBuild.indexOf('-')
  const core = dash < 0 ? withoutBuild : withoutBuild.slice(0, dash)
  const prerelease = dash < 0 ? '' : withoutBuild.slice(dash + 1)
  const numbers = core.split('.').map((part) => {
    const parsed = Number.parseInt(part, 10)
    return Number.isFinite(parsed) ? parsed : 0
  })
  return { numbers, prerelease }
}

/** 纯判定：本机版本 vs 上游最新版本 → 结论。 */
export function decideUpdate(current: string, latest: string): UpdateCheckResult {
  if (!latest.trim()) {
    return { status: 'unknown', current, reason: '上游没给出最新版本号' }
  }
  return compareVersions(latest, current) > 0
    ? { status: 'update-available', current, latest }
    : { status: 'up-to-date', current, latest }
}

/** 可注入的取数函数（单测用假实现，不联网）。入参是**裸包名**，不带版本后缀。 */
export interface UpdateCheckDeps {
  fetchLatest: (packageName: string) => Promise<string>
}

/** 默认实现：npm registry 的 `dist-tags.latest`。 */
export async function fetchNpmLatest(spec: string, timeoutMs = 15000): Promise<string> {
  const name = packageNameOfSpec(spec)
  if (name === '') throw new Error('这个来源没有包名')
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`npm registry 返回 ${response.status}`)
    const json = (await response.json()) as { 'dist-tags'?: { latest?: unknown } }
    const latest = json['dist-tags']?.latest
    if (typeof latest !== 'string' || !latest.trim()) throw new Error('npm registry 没给 dist-tags.latest')
    return latest.trim()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 查一个插件有没有新版。
 *
 * 不抛错：查不了就回 `unknown` / `error`，面板照实说，不把异常丢给 onClick。
 */
export async function checkExtensionUpdate(
  source: ExtensionSource | undefined,
  currentVersion: string,
  deps: UpdateCheckDeps = { fetchLatest: fetchNpmLatest }
): Promise<UpdateCheckResult> {
  if (!source || !source.kind) {
    return { status: 'unknown', current: currentVersion, reason: '来源未知（手动拷入的插件不查更新）' }
  }
  if (source.kind !== 'registry') {
    return {
      status: 'unknown',
      current: currentVersion,
      reason: `来源是 ${source.kind}，没有可靠的「最新版」可查`
    }
  }
  const current = currentVersion.trim()
  if (current === '') {
    return { status: 'unknown', current: '', reason: '本机没有版本号，无从比较' }
  }

  try {
    const name = packageNameOfSpec(source.spec)
    if (name === '') {
      return { status: 'unknown', current, reason: '这个来源解析不出包名' }
    }
    const latest = await deps.fetchLatest(name)
    return decideUpdate(current, latest)
  } catch (error) {
    return {
      status: 'error',
      current,
      reason: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 更新时交给安装管线的 spec：把 `name@1.73.23` 收成 `name`，
 * 让 npm 自己取最新 —— 否则「更新」会把同一个旧版本再装一遍。
 */
export function updateSpecOf(source: ExtensionSource): string {
  if (source.kind !== 'registry') return source.spec
  return packageNameOfSpec(source.spec)
}
