# 平台能力总览

> **一个能力一行。** 明细一律在 `detail/`，这里只做索引与状态。
> 状态词表与字段纪律见 [README.md](./README.md)。最后核对：**2026-12-10**（t3-iter-23 收尾：本轮动的是**可执行文件解析**——git 四顺位探测（T-617）、node / pwsh 探测合并成一条（T-625），落在壳 Rust 探测层与设置页；**图像预算口径**（T-627，历史图占位 / 贴图降采样 / token 按分辨率估算）属模型侧，不进本台账。实施中记一个台账缺口：「解析并 spawn 外部可执行文件」在现有 13 条里**没有独立行**（09 是计数器观测，07 是 shell 唤起），本轮先挂在 09 下观察、**不改总表数字**；下轮再碰这块就新增 14。**无状态词变更**）。

## 一、总表

| # | 能力 | 归属层 | Windows 实现 | 状态 | 明细 |
|---|---|---|---|---|---|
| 01 | 窗口轮廓与浮层（圆角/边框/阴影） | 壳 Rust | `overlay_window.rs:square_off`（DWM） | 已实现(Win) | [01](./detail/01-window-chrome.md) |
| 02 | WebView2 宿主（注入/CDP/可见性/进程模型） | 壳 Rust | `pane/cdp.rs`、`boot_window.rs`、`minimize_freeze.rs` | 已实现(Win) | [02](./detail/02-webview-host.md) |
| 03 | 常驻终端（PTY） | Node sidecar／壳（双轨） | `terminal.rs` 转发 → `node-pty`；或 worker `MiniPty`（in-box ConPTY） | 可复用（双轨） | [03](./detail/03-terminal-pty.md) |
| 04 | 全局快捷键与低级键盘钩子 | 壳 Rust | `shortcut_hook.rs`（`WH_KEYBOARD_LL`）、`tauri-plugin-global-shortcut` | 门控待归位 | [04](./detail/04-shortcuts.md) |
| 05 | 剪贴板与剪贴板历史面板 | 壳 Rust | `clipboard.rs`、`clipboard_window.rs`、`arboard` | 门控待归位 | [05](./detail/05-clipboard.md) |
| 06 | 屏幕截图与输入注入 | 壳 Rust | `desktop/capture.rs`、`desktop/input.rs` | 已实现(Win) | [06](./detail/06-capture-input.md) |
| 07 | Shell 集成（打开/图标/文件搜索） | 壳 Rust | `launcher/launch.rs`、`launcher/icons.rs`、`launcher/es/*` | 已实现(Win) | [07](./detail/07-shell-integration.md) |
| 08 | 单实例与开机自启 | 壳 Rust | `single_instance.rs`、`login_item.rs` | 需重写 | [08](./detail/08-instance-autostart.md) |
| 09 | 内存与进程观测 | 壳 Rust | `memory/counters.rs`、`boot_services.rs`、`webview_watch.rs` | 需重写 | [09](./detail/09-memory-observability.md) |
| 10 | 崩溃取证与启动追踪 | 壳 Rust | `crash_guard.rs`、`startup_trace.rs` | 需重写 | [10](./detail/10-crash-forensics.md) |
| 11 | 打包、安装与更新 | 构建 | `tauri.conf.json:bundle`、`nsis/installer.nsi`、`tauri-plugin-updater` | 需重写 | [11](./detail/11-packaging-update.md) |
| 12 | 渲染引擎假设（Chromium 专属调用） | 前端 | `vite.renderer.config.mts`、`shim/api-shim.js` | 门控待归位 | [12](./detail/12-renderer-engine.md) |
| 13 | Agent 桌面执行器（C# 侧系统调用） | C# runtime | `AgentRuntimeDesktopExecutor.Windows.cs` | 需重写 | [13](./detail/13-agent-desktop-executor.md) |

## 二、一眼看账

| 状态 | 条数 | 明细编号 |
|---|---:|---|
| 已实现(Win) | 4 | 01 / 02 / 06 / 07 |
| 可复用 | 1 | 03 —— 只差打包清单 |
| 门控待归位 | 3 | 04 / 05 / 12 —— **代价最低，先做这批** |
| 需重写 | 5 | 08 / 09 / 10 / 11 / 13 |
| 待评估 | 0 | — |
| 不适用 | 0 | 豁免理由空着未裁定，见 [waivers.md](./waivers.md) |

**合计 13 条 = 表格 13 行。** 每次动总表都要重算这一格，数字对不上就是漏了一行。

## 三、两条硬门禁（不是能力，是前置条件）

| 门禁 | 现状 | 后果 |
|---|---|---|
| 跨平台依赖未归位 | `Cargo.toml` 第 41、49 行的 `webview2-com` / `windows` 挂在**无条件** `[dependencies]` 下 | 非 Windows target 上 `cargo check` 第一步即失败 |
| 反向实现为零 | 全仓 `cfg(unix)` / `target_os="macos"` / `"linux"` 合计 **1 处**（`sysinfo_channel.rs`，且只是字符串分支） | 没有任何一个能力真的存在第二条实现 |

## 四、不在本台账范围

- 主仓带入的历史文档与旧实现（`docs/archive/main-repo/`）。
- 第三方 crate 自身的跨平台性（`notify`、`arboard`、`node-pty` 承办的部分，只在明细里记「已承办」）。
- 功能对等审查（那是 `docs/tauri-parity-audit.md` 的事，且是一次性快照）。
