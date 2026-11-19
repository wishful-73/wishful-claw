/**
 * T-412：够用的 semver —— 只为「宿主 vendor 里装的那版满不满足插件要的范围」这一问。
 *
 * 不引 `semver` 包：它要打进 sidecar bundle，而我们只需要 `^ ~ >= > <= < =` 和裸版本
 * 这几种写法（实测市场与 dsh 平台包的全部声明形式都在此列，没有 `||`、没有 `x.y`）。
 * 少一个依赖，少一份跟宿主 npm 版本漂移的风险。
 *
 * 预发布按 semver 规则比较（`0.2.2-rc.5 > 0.2.2-rc.3`，`1.0.0-rc.1 < 1.0.0`），
 * 这是必要项：市场要的正是 `>=0.2.2-rc.3 <0.3.0-0` 这种带 rc 的区间。
 */

export interface SemVer {
  major: number
  minor: number
  patch: number
  pre: (string | number)[]
}

export function parseVersion(text: string): SemVer | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim())
  if (!match) return null
  const pre = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre }
}

function comparePre(a: (string | number)[], b: (string | number)[]): number {
  if (a.length === 0 && b.length === 0) return 0
  // 没有预发布标记的版本更高（1.0.0 > 1.0.0-rc.1）
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (typeof left === 'number' && typeof right === 'number') {
      if (left !== right) return left < right ? -1 : 1
      continue
    }
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

export function compareVersions(a: SemVer, b: SemVer): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return comparePre(a.pre, b.pre)
}

/** `0.3.0-0` 这种「下一个区间下界」，用于把 `^` / `~` 展开成闭开区间。 */
function lowerBound(major: number, minor: number, patch: number): SemVer {
  return { major, minor, patch, pre: [0] }
}

interface Comparator {
  op: '>=' | '>' | '<' | '<=' | '='
  version: SemVer
}

function expand(token: string): Comparator[] | null {
  if (token === '' || token === '*' || token === 'latest') return []
  if (token.startsWith('^')) {
    const plain = parseVersion(token.slice(1))
    if (!plain) return null
    // ^0.0.x → 同 patch；^0.x.y → 同 minor；^x.y.z → 同 major
    let upper: SemVer
    if (plain.major !== 0) upper = { major: plain.major + 1, minor: 0, patch: 0, pre: [0] }
    else if (plain.minor !== 0) upper = { major: 0, minor: plain.minor + 1, patch: 0, pre: [0] }
    else upper = { major: 0, minor: 0, patch: plain.patch + 1, pre: [0] }
    return [
      { op: '>=', version: plain },
      { op: '<', version: upper }
    ]
  }
  if (token.startsWith('~')) {
    const plain = parseVersion(token.slice(1))
    if (!plain) return null
    return [
      { op: '>=', version: plain },
      { op: '<', version: lowerBound(plain.major, plain.minor + 1, 0) }
    ]
  }
  const matched = /^(>=|>|<=|<|=)?\s*(.+)$/.exec(token)
  if (!matched) return null
  // 前缀先剔掉再解析：`>=0.2.2-rc.3` 整串是解析不了的，剥掉 `>=` 才是一个版本。
  const plain = parseVersion(matched[2])
  if (!plain) return null
  return [{ op: (matched[1] as Comparator['op']) ?? '=', version: plain }]
}

/** 版本是否落在范围里。解析不了的范围一律当「满足」，交给 npm 自己裁决。 */
export function satisfies(version: string, range: string): boolean {
  const parsed = parseVersion(version)
  if (!parsed) return false
  const parts = range.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return true
  const comparators: Comparator[] = []
  for (const part of parts) {
    const expanded = expand(part)
    if (expanded === null) return true
    comparators.push(...expanded)
  }
  for (const { op, version: bound } of comparators) {
    const order = compareVersions(parsed, bound)
    const ok =
      op === '>=' ? order >= 0
      : op === '>' ? order > 0
      : op === '<=' ? order <= 0
      : op === '<' ? order < 0
      : order === 0
    if (!ok) return false
  }
  return true
}

/**
 * 区间里能取到的最低版本，用来在多个插件声明不一致时挑「新的那个」。
 * `>=0.2.2-rc.3` 与 `^0.0.1-rc.5` 相比，前者下限高 → 选前者。
 */
export function floorOf(range: string): SemVer | null {
  const parts = range.trim().split(/\s+/).filter(Boolean)
  for (const part of parts) {
    const plain = parseVersion(part.replace(/^(\^|~|>=|>|<=|<|=)/, ''))
    if (plain) return plain
  }
  return null
}
