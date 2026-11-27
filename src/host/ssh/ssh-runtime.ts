/**
 * SSH 域 —— sidecar 侧方法表（T-181）。
 *
 * ## 为什么在 sidecar 而不是 Rust
 *
 * 旧实现那套跑了很久：Node `ssh2` + 连接池 + SFTP，约 1600 行，验证过。
 * 本仓照抄的边际成本几乎为零，而 Rust 重写要引 `russh`、自己实现 SFTP 分块、
 * 还要把 tokio 运行时和 Tauri 的运行时隔开 —— 全是为了「不用 Node」这个目的本身。
 *
 * 更要紧的是：`ssh2` 和 `@types/ssh2` **本来就在 `package.json` 里**（T-150 搬 sidecar
 * 时一起带过来的），一个依赖都不用新增。
 *
 * ## 键的形态
 *
 * 通道名是冒号（`ssh:connection:list`），方法表键是斜杠（`ssh/connection/list`）——
 * 与 `runtime.mjs` 的 `channel.replace(/:/g, '/')` 完全一致。**注意是全部冒号都换**，
 * 这也是为什么这里统一走 `toSlashKeys` 而不是手写键：手写容易只换第一个。
 *
 * ## 与旧实现的差异（只有一处）
 *
 * 旧实现 `repository.ts` 用 Electron `safeStorage` 加密密码。本仓没有 Electron，
 * 降级为 base64 混淆（详见 `repository.ts` 的 codec 注释与 T-181 文档 §七）。
 * 除此之外所有处理函数体原样保留。
 */

import { closeAllSshConnections } from './connection-pool'
import { registerSshFsHandlers } from './ssh-fs-handlers'
import { registerSshHandlers } from './ssh-handlers'

type Handler = (params: unknown) => Promise<unknown>

/**
 * 冒号 → 斜杠。
 *
 * 不接受「就地改旧实现文件里的键名」的做法：那些文件以后还要从旧实现同步，
 * 改动点越多，同步冲突越多。转换只在这一个地方发生。
 */
function toSlashKeys(table: Record<string, Handler>): Record<string, Handler> {
  const out: Record<string, Handler> = {}
  for (const [channel, handler] of Object.entries(table)) {
    out[channel.replace(/:/g, '/')] = handler
  }
  return out
}

/**
 * 合并两张表。
 *
 * 两个 `register*` 各自新建内部对象，所以重复 import 也不会串数据；
 * 但两张表不该有同名通道 —— 真有的话后者静默覆盖前者，比报错更难查。
 * 目前分组：`ssh-handlers` 管连接/分组/会话/杂项，`ssh-fs-handlers` 只管 `ssh:fs:*`，
 * 集合不重叠。
 */
export const sshHandlers: Record<string, Handler> = {
  ...toSlashKeys(registerSshHandlers()),
  ...toSlashKeys(registerSshFsHandlers())
}

/** sidecar 退出时收尾：把所有 SSH 连接断开，别留半开连接。 */
export function shutdownSsh(): void {
  closeAllSshConnections()
}
