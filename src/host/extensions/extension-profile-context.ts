/**
 * T-447：告诉 dsh 市场「我们这个宿主是谁」。
 *
 * ## 为什么需要这个文件
 *
 * 市场（`dshmarket`）在列表里给每条插件标「能不能装」，靠的是
 * `deriveHostCompatibility(facts, hostVersion, hostPackages)`（`lib/discovery-compatibility.js`）。
 * 其中 `hostVersion` 来自 `dshHostInfo()`（`lib/dsh-install.js`），它只在三个地方找
 * `@deepseek-ai/dsh` 的 `package.json`：
 *
 *   1. `process.argv[1]` 向上 10 层（dsh CLI 的祖先目录）；
 *   2. Electron 的 resources 目录（官方 Desktop 壳）；
 *   3. `profileContext.installAnchor` —— **launcher 给嵌入式宿主留的官方通道**。
 *
 * 我们是 Tauri + node sidecar：①②都不成立。没给③的时候 `hostVersion === null`，
 * 声明了 `engines.dsh` / dsh peer 的条目一律显示「未知版本」并被挡下安装
 * （`client.js` 的 `hostIncompatibleUnknown`）。表现就是「部分插件说我们不满足安装条件」——
 * 只有声明过版本要求的那些被挡，没声明的照常，正好对上。
 *
 * ## 我们不编版本号
 *
 * T-412 已经把 `@deepseek-ai/dsh` 这一棵树 vendor 在 `<dataDir>/dsh-host/` 了
 * （现场实测 `version = 0.2.2-rc.5`，落在市场要的 `>=0.2.2-rc.3 <0.3.0-0` 里）。
 * 所以这里只做一件事：**把那个真实文件的位置报出去**。树没落地就返回 `null`，
 * 让市场显示「未知版本」—— 那时候我们确实不知道，编一个数才是骗人。
 *
 * ## 为什么是 getter 不是快照
 *
 * vendor 是异步落地的（`prepareDshHostFor`），可能晚于插件装载；市场那边也是
 * 每次查询都重读（`useLauncherInstallAnchor` 的注释专门写了这个时序问题）。
 * 所以 `profileContext.installAnchor` 用 getter，每次读都重新判。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { resolveDataPath } from '../lib/data-dir'

/** dsh 聚合包在树里的相对位置（`dshHostNodeModules()` 之下的固定结构）。 */
const DSH_PACKAGE_SEGMENTS = ['node_modules', '@deepseek-ai', 'dsh', 'package.json']

/**
 * 用户层补丁文件名。与 `@deepseek-ai/dsh-app-boot` 的 `PROFILE_PATCH_FILENAME` 同值，
 * 不另起名字 —— 官方读盘只认这一个。
 */
const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/**
 * 从 `<dataDir>/dsh-host` 这个目录算出锚点。纯函数，便于单测。
 *
 * 判据必须与市场的 `hostInfoFromAnchor()` 对齐：它 `readDshManifest(dirname(anchor))`
 * 之后要求 `name === '@deepseek-ai/dsh'`，名字不对就当没有。所以我们在这里先自己验一遍，
 * 免得报一个市场不认的路径过去、让「未知版本」以另一种形式复现。
 */
export function resolveInstallAnchorFrom(hostDir: string): string | null {
  const candidate = join(hostDir, ...DSH_PACKAGE_SEGMENTS)
  if (!existsSync(candidate)) return null
  try {
    // 与 `readManifest` 同一口径：记事本另存会写 BOM，JSON.parse 不跳。
    const manifest = JSON.parse(readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '')) as {
      name?: unknown
      version?: unknown
    }
    if (manifest.name !== '@deepseek-ai/dsh') return null
    if (typeof manifest.version !== 'string' || manifest.version.trim() === '') return null
    const absolute = resolve(candidate)
    return isAbsolute(absolute) ? absolute : null
  } catch {
    // 文件坏了等于没有 —— 不抛，宿主启动不该被一个清单拖住。
    return null
  }
}

/** 现场的 vendor 目录（`<dataDir>/dsh-host`）。 */
export function dshHostDir(): string {
  return resolveDataPath('dsh-host')
}

/**
 * `profileContext` 服务面。
 *
 * T-447 时只给 `installAnchor`（市场只读这一项）。T-498 刀 3a 补两项，
 * 因为官方 `configEditor` / `settings` 要它们：
 *
 * - `dir`：profile 目录。`<dataDir>/dsh-host` 正好是 dsh profile 的形状
 *   （`package.json` 的 `dependencies` 只挂 `@deepseek-ai/dsh`），
 *   `loadProfileDirectory('dsh', dir, installAnchor)` 就按这个读层。
 * - `patchPath`：用户层补丁文件。官方常量 `PROFILE_PATCH_FILENAME = 'cordis.patch.yml'`
 *   （`@deepseek-ai/dsh-app-boot`），**不是**我们另起的名字。
 *
 * `patchPath` **不主动创建**：官方读取路径能容忍不存在（`loadOptionalPatches` 返回
 * `undefined`、`configEditor.edit` 读不到就按空序列 `[]` 起步）。这里只报位置。
 */
export function createProfileContext(hostDir: string = dshHostDir()): {
  readonly installAnchor: string | null
  readonly dir: string
  readonly patchPath: string
  readonly home: string
  readonly overlays: readonly unknown[]
  readonly telemetryDisabledEnv: string | undefined
} {
  return {
    get installAnchor(): string | null {
      return resolveInstallAnchorFrom(hostDir)
    },
    get dir(): string {
      return hostDir
    },
    get patchPath(): string {
      return join(hostDir, PROFILE_PATCH_FILENAME)
    },
    /**
     * Harness home。官方语义是 `$DSH_HOME`（默认 `~/.dsh`），而我们**不去碰用户的**：
     * `readProfilePatches` 只会 `join(home, 'cordis.patch.yml')` 读一个全局层，
     * 用我们自己的数据根（`dsh-host` 的上一级）就能满足，且不越界读别人的配置。
     */
    get home(): string {
      return dirname(hostDir)
    },
    /** 启动期叠加的补丁：我们没有命令行 overlay，给空数组（必须是可迭代的，`undefined` 会抛）。 */
    get overlays(): readonly unknown[] {
      return []
    },
    /** 遥测关闭开关走环境变量，与官方同名；没设就是 `undefined`（官方按未关闭处理）。 */
    get telemetryDisabledEnv(): string | undefined {
      const value = process.env.DSH_TELEMETRY_DISABLED
      return typeof value === 'string' ? value : undefined
    }
  }
}
