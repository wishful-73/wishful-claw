/**
 * 「哪个目录才是扩展」的判定 —— T-446。
 *
 * 从 `extension-runtime-query.ts` 拎出来，两个理由：
 * 1. 原来枚举口径是「是不是目录」，而 `extensions/` 根下天然躺着两个不是扩展的目录
 *    （`node_modules` 依赖、`.dsh-market` 市场自有数据），于是面板与 `errors[]` 里长期挂着假失败；
 * 2. 这里不碰 `data-dir`（那个要 `app`），所以能直接单测 —— 线上跑的那份与测试钉的是同一段代码。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 这个名字看起来是不是扩展。
 *
 * 只排掉三类铁定不是扩展的：空名、`.` 开头的、`node_modules`。
 * 更严的那道（有没有 `extension.json`）在 `scanExtensionIds` 里，因为要碰盘。
 */
export function isExtensionDirectoryName(name: string): boolean {
  if (name === '' || name.startsWith('.')) return false
  if (name === 'node_modules') return false
  return true
}

/**
 * 扫一个扩展根目录，回真实扩展 id。
 *
 * 两道筛：名字先过 `isExtensionDirectoryName`，再要求目录里有 `extension.json` ——
 * 真实扩展一定有（`install-runner` 落盘时写），缺清单的残留目录不该在面板上冒充插件。
 * 只看清单在不在，不解析内容（解析在 `extension-manifest-loader.ts`）。
 */
export function scanExtensionIds(root: string): string[] {
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isExtensionDirectoryName(entry.name))
      .filter((entry) => existsSync(join(root, entry.name, 'extension.json')))
      .map((entry) => entry.name)
  } catch {
    // 读不了目录 = 一个都没装，不是错误。
    return []
  }
}
