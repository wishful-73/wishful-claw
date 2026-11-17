import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'
import { parseInstallSpec, type InstallSpec } from '@renderer/lib/extensions/install-spec'

/**
 * 把「要装什么」拼成一条「交给 agent 去做」的安装指令。
 *
 * 为什么不是自己 `npm i`：skill 市场先例（`skill-panel.tsx:202-233`）就是内嵌站点 + 浮动安装助手，
 * 装的动作由 agent 在会话里自己跑；老大原话也是「用户自己可以让 agent 去安装 dsh 系列的插件」
 * （见 `docs/plans/t3-iter-8/requirements/T-371.md` §四）。这里只负责把指令写准。
 *
 * 来源不再只认 npm 包名（T-375）：dsh 自己的安装入口是 `pnpm add <spec>`，spec 还包含 GitHub
 * 简写 / GitHub URL / SSH / tarball。归一化统一在 `lib/extensions/install-spec.ts`。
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

/** `npm` / `github` 说清路子，装的人（agent）才知道自己面对的是注册表包还是仓库。 */
const KIND_NOTE: Record<Exclude<InstallSpec['kind'], 'invalid'>, string> = {
  npm: '这是 npm 注册表里的包',
  github: '这是 GitHub 仓库，npm 会自己 clone 下来装',
  git: '这是 git 地址，npm 会自己 clone 下来装',
  tarball: '这是压缩包地址'
}

/**
 * 装完之后 `node_modules/` 里那个目录叫什么。
 *
 * 只有 npm spec 能直接写死（`@scope/pkg@1.2.3` → `@scope/pkg`）。github / tarball 装进来的
 * 目录名由**包里 `package.json` 的 `name`** 决定，跟 `owner/repo` 无关 —— 写 `node_modules/owner/repo`
 * 会让 agent 去找一个不存在的路径，所以留占位让它自己看新出现的目录。
 */
function installedDirName(spec: InstallSpec): string {
  if (spec.kind !== 'npm') return '<包名>'
  const at = spec.spec.lastIndexOf('@')
  return at > 0 ? spec.spec.slice(0, at) : spec.spec
}

function compose(context: {
  title: string
  spec: InstallSpec
  extensionId: string
  description?: string
}): string {
  const { title, spec, extensionId, description } = context
  const pkgLocation = installedDirName(spec)

  const lines: string[] = [
    `帮我把「${title}」装到本机（扩展 id：\`${extensionId}\`）。`,
    '',
    `1. 安装来源：\`${spec.spec}\` —— ${KIND_NOTE[spec.kind as keyof typeof KIND_NOTE] ?? '按 npm 的 spec 处理'}。`
  ]
  if (spec.repoUrl) lines.push(`   仓库：${spec.repoUrl}`)

  lines.push(
    '',
    `2. 目标目录：本机数据目录下的 \`extensions/${extensionId}/\`（开发版是 \`.wishful-work-dev\`，正式版是 \`.wishful-work\`，用当前 profile 的那个）。`,
    `   在该目录下执行：\`npm i ${spec.spec}\`（不需要 --save，装完目录里有 node_modules 即可）。`,
    '',
    '3. 装完在 `node_modules/` 下找到刚装进来的那个包（`@scope/name` 是两层目录），读它的 `package.json`，',
    '   找出真正的入口（`main` / `module` / `exports`），记成相对扩展目录的路径。',
    '',
    '4. 在扩展目录写 `extension.json`，形状如下（`entry`、`id`、`name`、`version` 是硬约束，别省）：',
    '```json',
    '{',
    '  "schemaVersion": 1,',
    `  "id": "${extensionId}",`,
    `  "name": "${title}",`,
    '  "version": "1.0.0",',
    `  "description": "${(description ?? '').replace(/"/g, '\\"').slice(0, 120)}",`,
    `  "entry": "node_modules/${pkgLocation || '<包名>'}/<入口文件>",`,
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
    '   装不成的话说清卡在哪一步（仓库连不上 / 包不存在 / 没有可加载入口），不要硬装。',
    '',
    '注意：装完不需要重启软件，`extension/list` 每次现读。'
  )

  return lines.join('\n')
}

/** 市场条目 → 安装指令。有包名按包名装，只有仓库按 GitHub 装（T-375 推翻了「只有仓库就不给装」）。 */
export function buildInstallPrompt(item: DshMarketItem): string {
  const source = item.npm?.trim() || item.repo?.trim() || ''
  if (!source) {
    return [
      `市场里的「${item.name}」（id：\`${item.id}\`）既没有 npm 包名也没有仓库地址，我装不了。`,
      '',
      '如果你手上有它的仓库地址或包名，可以在插件中心的「从 GitHub / 包名安装」里填进去。'
    ].join('\n')
  }
  return compose({
    title: item.name,
    spec: parseInstallSpec(source),
    extensionId: normalizeExtensionId(item.id),
    description: item.description
  })
}

/** 输入框里那种「任意 spec」→ 安装指令。id 从 spec 自己推，不额外问用户。 */
export function buildSpecInstallPrompt(spec: InstallSpec, title?: string): string {
  const name = title?.trim() || spec.label
  return compose({
    title: name,
    spec,
    extensionId: normalizeExtensionId(spec.label.replace(/^@[^/]+\//, ''))
  })
}
