/**
 * T-448：`extensions.json` 里的启用状态，宿主半也要认。
 *
 * ## 病根
 *
 * 启用状态唯一的真相在 `<dataDir>/extensions.json`（C# 侧 `ExtensionManifestStore` 写的）。
 * 渲染层一直按它过滤，可**宿主半从来不看**：`installedExtensionIds()` 只扫目录，
 * `ensureRuntime()` 见目录就起容器。于是用户在设置里关掉的插件，工具照样被收割进
 * `use_capability`、提示词片段照样注入、`host` 半的路由照样注册 —— 关与不关没有区别。
 *
 * ## 判据只有一条，且刻意保守
 *
 * **显式 `enabled === false` 才算禁用。** 缺条目、文件不存在、JSON 坏了、id 不在表里，
 * 一律视为启用。
 *
 * 理由是兼容：这个文件是 C# 侧按需补写的，历史装的、agent 用工具装的插件都不在里面
 * （现场实测 12 个已装扩展只有 5 条状态）。若把「缺条目」当禁用，升级一次等于把用户的
 * 插件全关了 —— 那是比现在的 bug 更坏的行为。
 *
 * ## 为什么每次都 stat 一次
 *
 * 写者是**另一个进程**（C# worker），我们没有它的通知通道；缓存失效只能靠文件戳。
 * 一次 `statSync` 的代价远小于「用户关了插件但 agent 还看得见工具」的代价。
 * 文件本身只有几 KB，重读也不贵。
 */

import { readFileSync, statSync } from 'node:fs'
import { resolveDataPath } from '../lib/data-dir'

const STATE_FILE = 'extensions.json'

/**
 * 纯函数：从 `extensions.json` 原文算出「显式禁用」的 id 集合。
 *
 * 抽出来是为了能单测 —— 不需要 dataDir，也不需要 C# worker。
 */
export function disabledIdsFrom(raw: string): Set<string> {
  const disabled = new Set<string>()
  let parsed: unknown
  try {
    // 记事本另存会写 BOM，`JSON.parse` 不跳。
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    // 半截文件（正在被另一个进程写）不该让插件全灭 —— 当作「没有禁用信息」。
    return disabled
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return disabled

  for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    if ((entry as { enabled?: unknown }).enabled === false) disabled.add(id)
  }
  return disabled
}

export function extensionsStatePath(): string {
  return resolveDataPath(STATE_FILE)
}

interface Cache {
  path: string
  stamp: string
  disabled: Set<string>
}

let cache: Cache | null = null

/**
 * 当前被显式禁用的扩展 id。
 *
 * 缓存按 `mtime + size` 失效：C# 侧用「写临时文件再 rename」的原子写法，
 * 所以戳变了就意味着内容变了。
 */
export function disabledExtensionIds(path: string = extensionsStatePath()): Set<string> {
  let stamp: string
  try {
    const info = statSync(path)
    stamp = `${info.mtimeMs}:${info.size}`
  } catch {
    stamp = 'missing'
  }
  if (cache !== null && cache.path === path && cache.stamp === stamp) return cache.disabled

  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    raw = ''
  }
  const disabled = disabledIdsFrom(raw)
  cache = { path, stamp, disabled }
  return disabled
}

/** 这个扩展现在是不是启用着（缺信息时按启用算，见文件头）。 */
export function isExtensionEnabled(id: string, path?: string): boolean {
  return !disabledExtensionIds(path).has(id)
}

/** 只给测试用：清掉缓存，别让上一个夹具的状态漏到下一个。 */
export function resetEnablementCache(): void {
  cache = null
}
