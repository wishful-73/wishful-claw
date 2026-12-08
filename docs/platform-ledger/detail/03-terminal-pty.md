# 03 常驻终端（PTY）

| 项 | 内容 |
|---|---|
| 归属层 | **双轨**：Node sidecar（旧，默认） / 壳 → `WishfulClaw.Worker`（新，可选） |
| 状态 | `可复用`（旧） / `已实现(Win)`（新，双轨验中） |
| Windows 实现 | 旧：`src/tauri/src/terminal.rs`（整块透传）→ `src/host/terminal/terminal-handlers.ts` → `node-pty`（ConPTY）；新（t3-iter-15）：`terminal.rs` 按 `WISHFUL_TERMINAL_BACKEND` 分流 → worker 的 `TerminalModule` → MiniPty（in-box ConPTY，无额外原生 DLL） |
| 依赖的 Windows 原语 | ConPTY（由 `node-pty` 承办）、`resources/sidecar/node_modules/node-pty/prebuilds/win32-x64/` |
| 其它平台等价物 | `node-pty` 自带 `darwin-arm64` / `darwin-x64` / `linux-x64` prebuild，走 `forkpty`，**不需要改代码** |
| 判据 | 目标平台 `npm run dev:full` 能 spawn 默认 shell、多行输出不乱码、`Ctrl+C` 只取消当前行不杀 shell、同一会话二次 `start` 复用同一 pty |

## 现状

终端特意放在 Node sidecar 而不是壳里，理由写在 `terminal.rs` 模块头：主仓就是 `node-pty`，要的是「历史回溯、PSReadLine 补全、回车回显、Ctrl+C 只取消当前行」这一整套体验，自己写 ConPTY 封装会立刻被用户看出差别。

**这一条是全部 13 条里最接近「白捡」的**：运行时零改动。

## 缺口

- **打包清单是 Windows 专属**：`src/tauri/nsis/installer.nsi` 只把 `prebuilds/win32-x64/conpty/*`（`conpty.dll`、`OpenConsole.exe`、`conpty.node`、`conpty_console_list.node`）列进安装/卸载段。换平台要按 prebuild 目录重列。
- 默认 shell 有平台分支但未验证：`terminal-handlers.ts` 里按 `process.platform` 选 PowerShell 优先；mac 应是 `zsh -l`、linux 应是 `$SHELL`。
- 中文输出乱码问题（T-304 一并处理）在 Windows 上已修，其它平台的编码假设未验证。

## 备注

- 需求：T-182（终端域整块转发）、T-304（退出码与二次 start 复用）、T-336 ~ T-346 / T-365（回显残渣清理）。**后一串不改 pty 本体** —— 清理全在 `stripSentinel`（纯字符串处理），换平台无需重做。
- 本域与 09（内存观测）无耦合，可以独立搬。

## t3-iter-15 追加：双轨（两条后端并存，2026-12-04）

**结论：C# 侧能接，但它“更好”的点不是性能。** 探针量到的硬事实（`design/terminal-dual-track-probe.md`）：

| 项 | 结果 |
|---|---|
| 敲键往返 | in-box ConPTY P50 **16.1 ms** vs node-pty **17.5 ms** —— 换库**不会**变快 |
| AOT 增量 | 接线后壳 exe **19.19 → 19.59 MB**（0.40 MB），**零新增原生 DLL**（MiniPty 走 in-box） |
| PSReadLine / 历史 / Ctrl+C | 与旧后端一致 |

双轨形态：`settings/general.json` 的 `wishfulclaw-settings.state.terminalBackend`（`worker` / `sidecar`），
环境变量 `WISHFUL_TERMINAL_BACKEND` 优先级最高；读一次就缓存（会话起在哪边就不能换边，UI 写「重启后生效」）。
旧路径 `terminal-handlers.ts` / `terminal.rs` **一行未删**，切回 `sidecar` 行为不变。

**下一轮（t3-iter-16）接手的第一件事**：刀 5「两条后端的 tab 都看得见、不串号」缺一个**不靠肉眼**的读法 ——
老大 2026-12-04 14:09：「T-539 刀 5 这个观测不了一点」。平台层的启示：
**“两套实现并存”这种能力，验收面必须先从日志 / 回执里读得出来**，否则双轨永远停在今日。

## t3-iter-19 追加：终端面新增 `terminal/show`（2026-12-08）

**结论：常驻终端从「建会话就拉起面板」改成「默认隐藏 + 按需 show」。**

| 项 | 内容 |
|---|---|
| 变更点 | `terminal-store._onCreated` 去掉 `setBottomTerminalDockOpen(sessionId, true)`；新增 `terminal/show` 动作 |
| 跨越的边界 | worker → 壳 Rust（`events.rs`）→ shim（`api-shim.js`）→ 渲染层 四段 |
| 有意保留 | 同会话匹配仍要 `activeTabId: id`（只收「自动开面板」，不收「新 tab 在前」）；`terminal:created` 事件、tab、buffer 全不变 |
| 为什么是 action 不是开关 | 开关会变成「用户得先知道有这东西才能用」；action 对应一句人话「我想看看」 |

**平台层的启示**：这一动作属「窗口可见性”而非「终端本体」，但它必须与终端域同链登记 ——
因为新事件是靠**三张表逐字一致**来保证方向的（`messagepack-channel-routing.ts` / `events.rs` / `api-shim.js`）。
第一次只改了一处，`守卫:事件方向` 直接报「渲染层有、Rust 缺 1 个：terminal:show」。
**新事件跨边界时，先找这三张表，不要从调用点往下改。**

需求：**T-587**（守卫闸 `tests/terminal-panel-hidden` 19 断言）。

## t3-iter-8 追加：pty 的生命周期不只归终端（2026-11-18）

**sidecar 被空闲回收时，挂在它身上的 pty 一起死**（T-380）。原来的保活名单只认
channels，pty / SSH / MCP 全会陪葬。这是平台层的教训而不是终端层的：**谁持有 pty，
谁就要在回收决策里被点名**，否则换任何壳（Tauri / Electron）都一样会死。
另一面：sidecar 重连后终端状态不回灌，就出现幽灵选项卡（T-378）。
回收决策与状态重同步都是「壳 ↔ sidecar」协议的一部分，号脉在 `09` 不在这里。
