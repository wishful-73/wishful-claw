/**
 * T-457：`extensions.json` 里的启用状态，宿主半也要认。
 *
 * ## 病根（两次）
 *
 * 第一次（T-448）：启用状态的真相在 `<dataDir>/extensions.json`（C# 侧
 * `ExtensionManifestStore` 写的）。渲染层一直按它过滤，可**宿主半从来不看**：
 * `installedExtensionIds()` 只扫目录，`ensureRuntime()` 见目录就起容器。于是用户在设置里
 * 关掉的插件，工具照样被收割进 `use_capability`、提示词片段照样注入、`host` 半的路由照样注册。
 *
 * 第二次（T-457，老大 2026-11-22 原话「未启用的插件怎么也占用了插槽，只有安装并且启用的
 * 插件才可以」）：T-448 定的判据是**「显式 `enabled === false` 才算禁用，缺条目一律算启用」**，
 * 理由是怕升级一次把用户插件全关。但这让「有目录、没登记」的插件永远自动启用 ——
 * 市场侧车直接拷进 `extensions/` 的插件从不经过 `install`，于是它们的座位永远在。
 * 老大看到的「没启用却占座」就是这批。
 *
 * ## 判据（T-457 起，反转过一次）
 *
 * **只有显式 `enabled === true` 才算启用。** 缺条目、文件不存在、对象形状不对，一律算
 * 未启用 —— 「装进磁盘」不等于「用户要用它」。
 *
 * 升级迁移靠 C# 侧 `ListExtensionsCore` 补登记（它会把未登记的目录按未启用写进
 * `extensions.json`），设置 → 插件里一键启用即可，不是黑箱。
 *
 * **唯一的例外是「读不出来」**：JSON 半截（另一个进程正在 rename 写入）时我们无法判断，
 * 此时保守按「全部启用」处理 —— 否则一次竞态就能让整机插件全灭。
 */

import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { resolveDataPath } from '../lib/data-dir'

const STATE_FILE = 'extensions.json'

/**
 * 纯函数：从 `extensions.json` 原文算出「显式启用」的 id 集合。
 *
 * 返回 `null` 表示**读不出来**（不是合法 JSON 对象）—— 调用方必须按「全部启用」兜底。
 * 空文件 / 空对象是**读得出来但没有启用项**，返回空集合。
 *
 * 抽出来是为了能单测 —— 不需要 dataDir，也不需要 C# worker。
 */
export function enabledIdsFrom(raw: string): Set<string> | null {
  // 记事本另存会写 BOM，`JSON.parse` 不跳。
  const text = raw.replace(/^\uFEFF/, '')
  if (text.trim().length === 0) return new Set()

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // 半截文件（正在被另一个进程写）不该让插件全灭 —— 当作「读不出来」。
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const enabled = new Set<string>()
  for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    if ((entry as { enabled?: unknown }).enabled === true) enabled.add(id)
  }
  return enabled
}

export function extensionsStatePath(): string {
  return resolveDataPath(STATE_FILE)
}

interface Cache {
  path: string
  stamp: string
  /** `null` = 文件读不出来（见 `enabledIdsFrom`）。 */
  enabled: Set<string> | null
}

let cache: Cache | null = null

/**
 * 当前被显式启用的扩展 id；`null` 表示读不出来、调用方应保守按启用处理。
 *
 * 缓存按 `mtime + size` 失效：C# 侧用「写临时文件再 rename」的原子写法，
 * 所以戳变了就意味着内容变了。
 */
export function enabledExtensionIds(path: string = extensionsStatePath()): Set<string> | null {
  let stamp: string
  try {
    const info = statSync(path)
    stamp = `${info.mtimeMs}:${info.size}`
  } catch {
    stamp = 'missing'
  }
  if (cache !== null && cache.path === path && cache.stamp === stamp) return cache.enabled

  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    raw = ''
  }
  const enabled = enabledIdsFrom(raw)
  cache = { path, stamp, enabled }
  return enabled
}

/** 这个扩展现在是不是启用着（只有显式 true 才算；读不出来时按启用兜底）。 */
export function isExtensionEnabled(id: string, path?: string): boolean {
  const enabled = enabledExtensionIds(path)
  return enabled === null ? true : enabled.has(id)
}

/** 只给测试用：清掉缓存，别让上一个夹具的状态漏到下一个。 */
export function resetEnablementCache(): void {
  cache = null
}

/**
 * T-461：把启用状态写进 `extensions.json` —— 与 C# 写的是**同一份文件、同一个形状**。
 *
 * 为什么宿主半要自己写：市场停用插件走的是 loader entry 的 `update`（见 `extension-service-stubs`
 * 的 `LoaderEntryView`），那条路在 node 侧，回不到渲染层的 `extension:update`。
 * 而 `ensureRuntime` / `enabledExtensionIds` 读的本来就是这份文件，写完立刻生效。
 *
 * 三条规矩：
 * 1. **读不出来就抛**，绝不拿空对象覆盖 —— 半截 JSON 时覆盖等于把用户所有插件的配置一键清零；
 * 2. 写临时文件再 `rename`，与 C# 侧同一种原子写法（它也会读这个文件）；
 * 3. 写完清缓存，下一次 `isExtensionEnabled` 立刻看到新值（不必等 mtime 精度）。
 */
export function setExtensionEnabled(
  id: string,
  enabled: boolean,
  path: string = extensionsStatePath()
): void {
  let root: Record<string, unknown> = {}
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    if (raw.trim().length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error('extensions.json 读不出来（可能是另一个进程正在写），这次启停没有生效')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('extensions.json 不是对象，拒绝覆盖')
      }
      root = parsed as Record<string, unknown>
    }
  }

  const previous = root[id]
  const entry =
    previous && typeof previous === 'object' && !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {}
  entry.enabled = enabled
  // 缺这两项的不是我们装出来的（市场侧车拷进来的），补上最小形状，C# 下次读得懂。
  if (typeof entry.installedAt !== 'number') entry.installedAt = Date.now()
  if (entry.config === undefined) entry.config = {}
  root[id] = entry

  const temp = `${path}.t461-${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(root, null, 2), 'utf8')
  renameSync(temp, path)
  cache = null
}
