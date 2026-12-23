/**
 * T-545：vendor 树（`<数据目录>/dsh-host/node_modules`）的**完整性**判据。
 *
 * ## 为什么需要它
 *
 * `dsh-platform.ts` 的 `installedVersion()` 只看聚合包自己的 `package.json` 在不在，
 * 答不了「那棵树还在不在」。一次被中断的 npm install（关窗、断网、超时）会留下
 * 「清单已落地、依赖缺一半」的半棵树，之后每次启动都判「已装好、不用动」——
 * 这台机器就永远坏着，而且**不再报错**，只能手工删目录。
 *
 * 现场（2026-12-01，另一台机器）：所有插件的服务端半都没起来、出口全 404、
 * 市场界面写「插件市场已停止运行」，而且因为失败原因走的是 `logInfo`（默认级别
 * `error` 会过滤掉），日志里一条线索都没有。
 *
 * ## 为什么不丰验
 *
 * 直接依赖 91 个，一份被中断的安装最先缺的就是它们；递归到 672 个传递依赖是秒级开销，
 * 放在每次装载的路径上不划算。实测（2026-12-01，完整安装）这 91 个**全部**在顶层、
 * 零嵌套，所以「顶层缺 = 树有洞」这条判据不会误报。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** dsh 的聚合包：装它一棵树，就相当于把「dsh 宿主自己的 node_modules」搬到本地。 */
const DSH_META = '@deepseek-ai/dsh'

/**
 * 宿主自己会直接 `loadVendorModule()` / 在 `wishful-host` 行里挂载的包（2026-12-22）。
 *
 * 它们不能只靠已装那一代 `@deepseek-ai/dsh` 的 `dependencies` 来推：老一代（0.1.x）
 * 清单里压根没有 `dsh-host-webserver` 等新包，`missingVendorDeps` 只看聚合包清单
 * 会判「完整」，于是旧树永远不升级，插件市场起不来、报缺包。
 */
export const HOST_REQUIRED_VENDOR_PACKAGES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-config-editor',
  '@deepseek-ai/dsh-credentials-local',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-fs-local',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-skill',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools'
] as const

export interface VendorTreeInspection {
  /** 聚合包直接依赖或宿主必用包里，顶层 `node_modules` 缺哪些。 */
  missing: string[]
  /** `missing` 里不在已装聚合包依赖清单中的那些 —— 说明已装的那一代太旧，缺的是新包。 */
  undeclared: string[]
}

/**
 * 检查 vendor 树：读不到清单时视为完整（包本身就不在，由 `installedVersion()` 判没装）。
 */
export function inspectVendorTree(
  modulesDir: string,
  requiredPackages: readonly string[] = []
): VendorTreeInspection {
  let deps: string[]
  try {
    const meta = JSON.parse(
      readFileSync(join(modulesDir, ...DSH_META.split('/'), 'package.json'), 'utf8').replace(/^\uFEFF/, '')
    ) as { dependencies?: unknown }
    if (!meta.dependencies || typeof meta.dependencies !== 'object') return { missing: [], undeclared: [] }
    deps = Object.keys(meta.dependencies as Record<string, unknown>)
  } catch {
    return { missing: [], undeclared: [] }
  }
  const declared = new Set(deps)
  const wanted = [...new Set([...deps, ...requiredPackages])]
  const missing = wanted.filter((name) => !existsSync(join(modulesDir, ...name.split('/'), 'package.json')))
  const undeclared = missing.filter((name) => !declared.has(name))
  return { missing, undeclared }
}

/**
 * vendor 树里缺哪些包（聚合包直接依赖 + 宿主必用包，按顶层位置查）。
 */
export function missingVendorDeps(
  modulesDir: string,
  requiredPackages: readonly string[] = []
): string[] {
  return inspectVendorTree(modulesDir, requiredPackages).missing
}
