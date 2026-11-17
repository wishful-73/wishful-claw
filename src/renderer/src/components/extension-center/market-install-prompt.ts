import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'

/**
 * 把一条市场条目拼成「交给 agent 去做」的安装指令。
 *
 * 为什么不是自己 `npm i`：skill 市场先例（`skill-panel.tsx:202-233`）就是内嵌站点 + 浮动安装助手，
 * 装的动作由 agent 在会话里自己跑；老大原话也是「用户自己可以让 agent 去安装 dsh 系列的插件」
 * （见 `docs/plans/t3-iter-8/requirements/T-371.md` §四）。这里只负责把指令写准。
 *
 * 指令里的每条硬约束都对应归一化器的一行校验，少一条 agent 就会撞墙：
 * - `schemaVersion` 必须 1、`id` 2~64 位小写字母/数字/_/-（`ExtensionManifestNormalizer.cs:41-50`）
 * - `name` / `version` 必填（`:52-61`）
 * - `tools` 与 `views` 不能都为空（`:68-71`）
 * - `kind: "cordis"` 的工具必须带 `entry`（`:74-77`）
 */

/** 上游 id 可能含大写或点，而扩展 id 只认 `[a-z0-9_-]`。 */
export function normalizeExtensionId(raw: string): string {
  const lowered = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (lowered.length >= 2) return lowered.slice(0, 64)
  // 兜底：极短的 id 补上前缀，否则必然过不了 2~64 位的校验
  return `dsh-${lowered}`.slice(0, 64)
}

export function buildInstallPrompt(item: DshMarketItem): string {
  const extensionId = normalizeExtensionId(item.id)
  const packageName = item.npm?.trim() ?? ''
  const lines: string[] = [
    `帮我把 DSH 插件市场里的「${item.name}」装到本机（id：\`${item.id}\`，作者：${item.author ?? '未知'}）。`,
    ''
  ]

  if (packageName) {
    lines.push(`1. npm 包名：\`${packageName}\``)
  } else {
    lines.push(`1. 这个条目没有 npm 包，只有仓库：${item.repo ?? '（缺失）'} —— 先判断能不能拿到可加载的入口，拿不到就告诉我装不了，不要硬装。`)
  }
  if (item.repo) lines.push(`   仓库：${item.repo}`)

  lines.push(
    '',
    '2. 目标目录：本机数据目录下的 `extensions/' + extensionId + '/`（开发版是 `.wishful-work-dev`，正式版是 `.wishful-work`，用当前 profile 的那个）。',
    packageName
      ? `   在该目录下安装：\`npm i ${packageName}\`（不需要 --save，装完目录里有 node_modules 即可）。`
      : '   把仓库源码放到该目录下。',
    '',
    '3. 读 `node_modules/' + (packageName || '（包名）') + '/package.json`，找出真正的入口（`main` / `module` / `exports`），记成相对扩展目录的路径。',
    '',
    '4. 在扩展目录写 `extension.json`，形状如下（`entry`、`id`、`name`、`version` 是硬约束，别省）：',
    '```json',
    '{',
    '  "schemaVersion": 1,',
    `  "id": "${extensionId}",`,
    `  "name": "${item.name}",`,
    '  "version": "1.0.0",',
    `  "description": "${(item.description ?? '').replace(/"/g, '\\"').slice(0, 120)}",`,
    '  "entry": "node_modules/' + (packageName || 'pkg') + '/<入口文件>",',
    '  "tools": [',
    '    { "name": "<插件实际注册的工具名>", "description": "<一句话>", "kind": "cordis" }',
    '  ]',
    '}',
    '```',
    '   - `id` 只能用小写字母、数字、`_`、`-`，2~64 位；',
    '   - `tools` 与 `views` 不能都为空（纯 UI 插件才只写 `views`，而这类插件在本壳跑不了）；',
    '   - 工具名要从插件源码里 `tools.register(...)` 那几行抄，不要自己编 —— 编了面板会显示一个点不动的工具。',
    '',
    '5. 装完把扩展 id 报给我，我要在「已安装」里确认它是否出现、工具数对不对。',
    '',
    '注意：装完不需要重启软件，`extension/list` 每次现读。'
  )

  return lines.join('\n')
}
