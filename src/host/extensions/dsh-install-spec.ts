/**
 * 需求 #16：选 dsh 平台包的安装目标。
 *
 * 从 `dsh-platform.ts` 拆出来：宿主 vendor 那一代 / 完整性与 profile 都在那边，
 * 这里只负责「下次 npm 该装哪个 spec」这一小段纯决策，回归在 `tests/dsh-platform/`。
 */

import { compareVersions, floorOf, parseVersion, satisfies } from './dsh-semver'

const DSH_META = '@deepseek-ai/dsh'

/**
 * 宿主验证过的 dsh 平台包版本（与本机 work 里跑通的树对齐）。
 *
 * 不能把 `npm install` 直接交给插件写的宽范围去挑最新：
 * - Node < 24.22.3 时，市场 `1.88.8` 的 peer 带 `^0.3.0-alpha.1`，npm 按 engines 过滤后会挑
 *   `0.2.3-alpha.1`；这一代的 `dsh-app-boot` 从 `cordis-plugin-loader@1.1.0` 导入了它没有的
 *   `EntryValidationError`，`dsh-app-boot` / `dsh-config-editor` 直接 import 失败，被
 *   `loadVendorModule` 吞成「vendor 缺包」，市场服务半起不来。
 * - Node >= 24.22.3 时则会挑 `0.3.0-rc.4`，同样超出宿主验证范围。
 *
 * 所以只要所有插件的范围合起来仍允许这一代，就钉它；范围不允许时才退回插件 `range`。
 */
export const PINNED_DSH_VERSION = '0.2.1-rc.5'

/** 插件 peer 合集是否允许验证代（日志判因、测试用）。 */
export function allowsPinnedDsh(range: string): boolean {
  return satisfies(PINNED_DSH_VERSION, range)
}

function verifiedDshSpec(range: string): string | null {
  return allowsPinnedDsh(range) ? `${DSH_META}@${PINNED_DSH_VERSION}` : null
}

/**
 * 选下次 `npm install` 要装哪个 spec；返回 null 表示保留已装那代不动。
 *
 * - 插件范围允许验证代：钉在 `PINNED_DSH_VERSION`（坏 alpha / 未验证的新代都拉回来）。
 * - 已装且完整、但比插件要求的代更新：不降级（null）。
 * - 已装但只是半棵树（缺的包在它的清单里）：原地重装同一个 `have`。
 * - 缺的包不在它的清单里（老一代没有新包，`undeclared` 非空）：按 `range` 升到新一代。
 */
export function chooseDshInstallSpec(
  have: string | null,
  range: string,
  complete: boolean,
  undeclared: readonly string[]
): string | null {
  const verified = verifiedDshSpec(range)
  if (verified !== null) {
    // 已装就是验证代且完整：不动；其余一律重装成验证代（首装、半棵树、npm 挑到的坏代）。
    return have === PINNED_DSH_VERSION && complete ? null : verified
  }
  // 范围不允许验证代时，沿用原来的代际策略。
  // 已装且完整、也满足范围：保留，不做无意义的原位重装。
  if (have !== null && complete && satisfies(have, range)) return null
  // 已装的代际更新就不降级：老的 0.0.1 代插件（dsh-fs 那种）会要求 `^0.0.1-rc.x`，
  // 跟着它退回去会把市场的包一起拖下水，而且下次市场再触发又要升回来 —— 来回拉锯。
  // 老插件到时候缺导出，那是它该升级；如实报错比闷声降级好。
  const haveFloor = have ? parseVersion(have) : null
  const wantFloor = floorOf(range)
  const downgradeGuard = haveFloor !== null && wantFloor !== null && compareVersions(haveFloor, wantFloor) > 0
  // 完整时保留；半棵树是例外，不补齐的话这台机器上所有 dsh 插件都起不来。
  if (downgradeGuard && complete) return null
  const reuseHave = downgradeGuard && have !== null && undeclared.length === 0
  return `${DSH_META}@${reuseHave ? have : range}`
}
