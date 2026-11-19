# 03 常驻终端（PTY）

| 项 | 内容 |
|---|---|
| 归属层 | Node sidecar（壳只转发） |
| 状态 | `可复用` |
| Windows 实现 | `src/tauri/src/terminal.rs`（整块透传）→ `src/host/terminal/terminal-handlers.ts` → `node-pty`（ConPTY） |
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

## t3-iter-8 追加：pty 的生命周期不只归终端（2026-11-18）

**sidecar 被空闲回收时，挂在它身上的 pty 一起死**（T-380）。原来的保活名单只认
channels，pty / SSH / MCP 全会陪葬。这是平台层的教训而不是终端层的：**谁持有 pty，
谁就要在回收决策里被点名**，否则换任何壳（Tauri / Electron）都一样会死。
另一面：sidecar 重连后终端状态不回灌，就出现幽灵选项卡（T-378）。
回收决策与状态重同步都是「壳 ↔ sidecar」协议的一部分，号脉在 `09` 不在这里。
