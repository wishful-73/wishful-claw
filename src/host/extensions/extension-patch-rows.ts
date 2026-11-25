/**
 * T-475 刀 1：把扩展的 `cordis.patch.yml` 读成**行表**。
 *
 * ## 为什么需要它
 *
 * dsh 插件的标准形态是「主包 + N 个附加行」：主包的 `apply()` 只注册自己那一族路由，
 * 把功能拆出去的子包（壁纸引擎的 `media-bridge` / `fonts` / `glass` …）靠 patch 文件里的
 * `insert` 行追加到宿主的行表。我们从不读这个文件 ⇒ 子包一条都不装载、也不报错，
 * 插件「看起来装上了」，实际少一大半功能（T-475 §二 的三条铁证）。
 *
 * ## 只认 `insert`，其余如实记账
 *
 * patch 里还有两种我们**故意不做**的语句：
 * - 顶层 `- id: x` + `config:` —— 覆盖已有行的配置（update 语义）；
 * - `remove` 语义的行。
 *
 * 尤其是带 `!!js` 的 config（composer-plus 的 `session-query-sqlite` 行就是这么写的），
 * 求值 = 在宿主进程里跑插件给的代码，不能顺手做。它们进 `skipped`，由调用方打成一条
 * 明确的日志 —— 宁可说「这 1 条没应用」，也不能静默。
 *
 * ## 解析范围刻意窄
 *
 * 不引 yaml 依赖（不为一个补丁文件给安装包加体积），只认 patch 实际出现的形状：
 * `- insert:` 块内每行 `- id:` / `name:` / `disabled:`。值只支持行内标量，
 * 带引号就剥引号。字段之外的键（config 等）忽略但不报错 —— 装载行本身只需要 id 与包名。
 */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** 一条可装载的行。`name` 是**真包名**（`ctx.plugin` 要 resolve 的就是它）。 */
export interface PatchRow {
  id: string
  name: string
  /** 上游语义：行自带开关，`disabled: true` 的行默认不起。 */
  disabled: boolean
}

/** 读到了但没应用的语句，逐条带行号 —— 日志里能直接指给人看。 */
export interface PatchSkip {  line: number
  text: string
  reason: string
}

export interface PatchReadResult {
  /** 实际读的文件；没配 patch 或文件不存在时为 null（不是错误）。 */
  file: string | null
  rows: PatchRow[]
  skipped: PatchSkip[]
}

/**
 * 一条 patch 行的**装载结果**（T-475 刀 2）。
 *
 * `bundled` 是「这行就是主包自己」—— 上游 patch 的第一行就是主包，它已经由
 * `pluginEntries` 装过了，再装一遍就是同一插件两个 fiber。
 */
export interface PatchRowLoadState {
  id: string
  name: string
  status: 'bundled' | 'disabled' | 'started' | 'waiting' | 'failed'
  /** `failed` 的原因；`waiting` 时留空。 */
  error?: string
  /** `waiting` 时缺的服务名。 */
  waitingFor?: string[]
}

const PATCH_FILE = 'cordis.patch.yml'

/**
 * `./node_modules/<pkg>/lib/index.js` → `<extDir>/node_modules/<pkg>`。
 *
 * patch 文件在**包根**下而不是扩展目录下（实测 6 个市场插件全如此），
 * 而清单里写的 `./cordis.patch.yml` 是相对包根的。
 */
function packageRootOfEntry(extDir: string, entry: unknown): string | null {
  if (typeof entry !== 'string' || !entry.trim()) return null
  const abs = isAbsolute(entry) ? entry : resolve(extDir, entry)
  const normalized = abs.replace(/\\/g, '/')
  const marker = '/node_modules/'
  const at = normalized.lastIndexOf(marker)
  if (at < 0) return null
  const rest = normalized.slice(at + marker.length)
  const segments = rest.split('/')
  const pkgName = segments[0].startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
  if (!pkgName) return null
  return join(extDir, 'node_modules', ...pkgName.split('/'))
}

/** 定位 patch 文件：清单声明的路径优先，其次扩展目录 / 包根下的默认名。 */
export function locatePatchFile(extDir: string, manifest: Record<string, unknown>): string | null {
  const bundle = manifest.dshBundle as { patch?: unknown } | undefined
  const declared = typeof bundle?.patch === 'string' && bundle.patch.trim() ? bundle.patch.trim() : null
  const pkgRoot = packageRootOfEntry(extDir, manifest.entry)

  const candidates: string[] = []
  if (declared) {
    candidates.push(isAbsolute(declared) ? declared : resolve(extDir, declared))
    if (pkgRoot) candidates.push(resolve(pkgRoot, declared))
  }
  candidates.push(join(extDir, PATCH_FILE))
  if (pkgRoot) candidates.push(join(pkgRoot, PATCH_FILE))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** 行内标量：剥引号、去行尾注释。`!!js` 这类标签原样留着（调用方据此拒绝）。 */
function scalarOf(raw: string): string {
  let value = raw.trim()
  // 行尾注释：`name: foo  # 说明` —— 只在不处于引号内时才算注释。
  const quote = value[0] === "'" || value[0] === '"' ? value[0] : null
  if (quote) {
    const end = value.indexOf(quote, 1)
    if (end > 0) value = value.slice(0, end + 1)
  } else {
    const hash = value.indexOf(' #')
    if (hash >= 0) value = value.slice(0, hash)
  }
  value = value.trim()
  if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.endsWith(value[0])) {
    value = value.slice(1, -1)
  }
  return value.trim()
}

/**
 * 读行表。**任何语法不认识都不抛** —— 一条坏行不该让整个插件装不上，
 * 但每条都会进 `skipped` 让人看见。
 */
export function readPatchRows(extDir: string, manifest: Record<string, unknown>): PatchReadResult {
  const file = locatePatchFile(extDir, manifest)
  if (!file) return { file: null, rows: [], skipped: [] }

  let text: string
  try {
    // BOM：记事本另存 UTF-8 会写，YAML 不跳（同 `readManifest` 的坑）。
    text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return { file, rows: [], skipped: [{ line: 0, text: file, reason: 'patch 文件读不了' }] }
  }

  const rows: PatchRow[] = []
  const skipped: PatchSkip[] = []
  const lines = text.split(/\r?\n/)
  /** 当前是否在 `- insert:` 块里（缩进 > 0 的行都属于它）。 */
  let inInsert = false
  /** 正在拼的那一行；遇到下一个 `- id:` 就收口。 */
  let current: { id?: string; name?: string; disabled?: boolean; line: number } | null = null

  const flush = (): void => {
    if (!current) return
    if (!current.id) {
      skipped.push({ line: current.line, text: 'insert 行没有 id', reason: '缺 id' })
    } else if (!current.name) {
      skipped.push({
        line: current.line,
        text: `- id: ${current.id}`,
        reason: '缺 name（行 id 不是包名，resolve 不了）'
      })
    } else {
      rows.push({ id: current.id, name: current.name, disabled: current.disabled === true })
    }
    current = null
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const lineNo = i + 1
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = raw.length - raw.trimStart().length
    // 顶层语句：缩进 0 的 `- xxx`
    if (indent === 0 && trimmed.startsWith('-')) {
      flush()
      const body = trimmed.slice(1).trim()
      if (body === 'insert:' || body === 'insert: []') {
        inInsert = true
        continue
      }
      inInsert = false
      // 顶层 `- id:` 是 update 语义（覆盖已有行的 config）；其余是 remove 等。
      const key = body.split(':')[0]?.trim() ?? ''
      skipped.push({
        line: lineNo,
        text: trimmed,
        reason:
          key === 'id'
            ? 'update 语义（覆盖已有行的 config，可能含 !!js，不做）'
            : `不支持的顶层语句：${key || trimmed}`
      })
      continue
    }

    if (!inInsert) {
      // 顶层块内部的普通键（比如 update 语句的 config 子项）—— 已由上面那条记账覆盖。
      continue
    }

    // insert 块内
    if (trimmed.startsWith('- ')) {
      // 新行的第一条字段
      const body = trimmed.slice(2).trim()
      const colon = body.indexOf(':')
      if (colon < 0) {
        skipped.push({ line: lineNo, text: trimmed, reason: '字段不是 key: value' })
        continue
      }
      const key = body.slice(0, colon).trim()
      const value = scalarOf(body.slice(colon + 1))
      if (key === 'id') {
        flush()
        current = { id: value, line: lineNo }
      } else {
        skipped.push({ line: lineNo, text: trimmed, reason: `insert 块里的未知字段：${key}` })
      }
      continue
    }

    if (!current) {
      skipped.push({ line: lineNo, text: trimmed, reason: '字段不属于任何 insert 行' })
      continue
    }
    const colon = trimmed.indexOf(':')
    if (colon < 0) {
      skipped.push({ line: lineNo, text: trimmed, reason: '字段不是 key: value' })
      continue
    }
    const key = trimmed.slice(0, colon).trim()
    const value = scalarOf(trimmed.slice(colon + 1))
    if (key === 'name') current.name = value
    else if (key === 'disabled') current.disabled = value === 'true'
    // config / 其它键：装载行用不到，静默忽略（不是「没应用」，是「不需要」）。
  }
  flush()

  return { file, rows, skipped }
}
