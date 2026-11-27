/**
 * T-510 刀一：`wishful-host` bundle patch 层 —— 我们自己的 dsh profile 层。
 *
 * ## 为什么要有这一层
 *
 * 官方 dsh 的服务**本来就是树上的行**（`@deepseek-ai/dsh-base/cordis.patch.yml` 里
 * `systemPrompt` / `tools` / `settings` / `config-editor` 各占一行），行序不承载加载语义，
 * 激活由 `inject` 驱动。我们一直是「树外手工 `ctx.plugin()`」，顺序靠人排 —— 每加一个服务
 * 就要重排一次，T-508 / T-499 的补丁都是这个分裂的产物（T-510 §三）。
 *
 * 这一层把我们的服务声明成与官方同形状的行：`id` 与 `name` 照官方写，`config` 为空对象。
 * 包落在 `<dsh-host>/node_modules/wishful-host/`，`dsh.bundle.patch` 指向同目录的
 * `cordis.patch.yml` —— 这样官方 `loadProfileDirectory` 能解析它，市场读 `dsh.profile.bundles`
 * 时也能看见这一层。
 *
 * ## 为什么同时导出 JS 行
 *
 * `mountRootInclude(ctx, 根配置, patches, …)` 的 `patches` 是**行对象数组**，不是文件名。
 * 盘上那份 YAML 是给官方 profile 解析与市场看的账；真正喂给 Loader 的是导出的数组，
 * 两者由 `WISHFUL_HOST_PATCH_YAML` 一处生成，避免「盘上一套、内存一套」。
 *
 * ## 这一层的边界
 *
 * 只声明**已经真实存在**的官方服务（vendor 里装得到、插件 `inject` 得到）。
 * 不声明 `session` / `agent` / `hmr` / `plugin-manager` 那套 dsh 自己的 agent 运行时 ——
 * 我们的 agent 在 C# 侧，声明了就是假账（D-002）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dshHostDir } from './dsh-platform'

/** bundle 包名：`dsh.profile.bundles` 里追加的就是它。 */
export const WISHFUL_HOST_BUNDLE = 'wishful-host'

/** 一条 patch 行：与官方 `cordis.patch.yml` 的 `insert:` 行同形状。 */
export interface WishfulHostRow {
  id: string
  name: string
  config?: Record<string, unknown>
  inject?: string[]
}

/**
 * 服务行清单。
 *
 * `id` 与 `@deepseek-ai/dsh-base` 保持一致（这是 `configEditor` 的命名空间，也是
 * 市场按行 id 对账的依据）；`name` 指向 vendor 里真实存在的包。
 *
 * 顺序照抄官方（`systemPrompt` 在 `tools` 前、`config-editor` 在 `settings` 前）——
 * 不是因为这层靠顺序生效，而是行序为读者服务；真要缺了依赖，`inject` 会拦住。
 */
export const WISHFUL_HOST_SERVICE_ROWS: readonly WishfulHostRow[] = [
  { id: 'systemPrompt', name: '@deepseek-ai/dsh-system-prompt', config: {} },
  { id: 'fs', name: '@deepseek-ai/dsh-fs-local', config: {} },
  { id: 'tools', name: '@deepseek-ai/dsh-tools', config: {} },
  { id: 'config-editor', name: '@deepseek-ai/dsh-config-editor', config: {} },
  { id: 'settings', name: '@deepseek-ai/dsh-settings', config: {} }
]

/**
 * 盘上的 `cordis.patch.yml`。
 *
 * 单个 `insert:` 段包住全部行：官方只认 `{ insert: [...] }` 这种「插入」写法，
 * 裸行是「改已有条目」，传进去只会得到 `patch: entry … not found`（T-499 §刀 2 实测）。
 */
export const WISHFUL_HOST_PATCH_YAML = [
  '# wishful-host：WishfulClaw 自己的 dsh profile 层（T-510）。',
  '# 服务行与 @deepseek-ai/dsh-base 同形状；行序不承载加载语义，激活由 inject 驱动。',
  '- insert:',
  ...WISHFUL_HOST_SERVICE_ROWS.map((row) =>
    [`    - id: ${row.id}`, `      name: '${row.name}'`, '      config: {}'].join('\n')
  ),
  ''
].join('\n')

/** 喂给 `mountRootInclude` 的 patches 数组（与盘上那份同源）。 */
export function wishfulHostPatchRows(): { insert: WishfulHostRow[] }[] {
  return [{ insert: WISHFUL_HOST_SERVICE_ROWS.map((row) => ({ ...row, config: { ...row.config } })) }]
}

/** bundle 包目录。 */
export function wishfulHostBundleDir(dir: string = dshHostDir()): string {
  return join(dir, 'node_modules', WISHFUL_HOST_BUNDLE)
}

/**
 * 确保 bundle 包在盘上（幂等，内容不变不重写）。
 *
 * 写不进去就抛：这一层不在，`dsh.profile.bundles` 里那一条就是悬空的假账，
 * 不如当场报出来。
 */
export function ensureWishfulHostBundle(dir: string = dshHostDir()): string {
  const root = wishfulHostBundleDir(dir)
  const manifestPath = join(root, 'package.json')
  const patchPath = join(root, 'cordis.patch.yml')
  const manifest = `${JSON.stringify(
    {
      name: WISHFUL_HOST_BUNDLE,
      version: '0.0.0',
      private: true,
      description: 'WishfulClaw 的 dsh 服务层：服务行声明（T-510）',
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    },
    null,
    2
  )}\n`

  try {
    mkdirSync(root, { recursive: true })
    writeIfChanged(manifestPath, manifest)
    writeIfChanged(patchPath, WISHFUL_HOST_PATCH_YAML)
  } catch (error) {
    throw new Error(
      `wishful-host bundle 写不进盘：${error instanceof Error ? error.message : String(error)}`
    )
  }
  return root
}

function writeIfChanged(file: string, content: string): void {
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return
  writeFileSync(file, content, 'utf8')
}
