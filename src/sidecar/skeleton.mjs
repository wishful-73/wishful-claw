/**
 * 骨架入口（T-150 步骤 1）。
 *
 * 只验证协议，不连渠道：`plugin/start` 是登记式假实现。
 * 真运行时在 `runtime.mjs`（步骤 3）。
 *
 * 壳侧选哪个入口由 `WISHFUL_CLAW_SIDECAR_ENTRY` 决定；默认找的是本文件，
 * 因为步骤 1 的验收探针就是冲着它写的 —— 等步骤 3 的真机验收
 * （扫码登录 → 收消息 → 回复）过完再切默认，避免中途「探针绿、渠道半通」
 * 这种更难排查的状态。
 */

import { startBridge } from './main.mjs'

startBridge()
