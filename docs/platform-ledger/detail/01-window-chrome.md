# 01 窗口轮廓与浮层

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust（+ 前端 CSS 圆角） |
| 状态 | `已实现(Win)` |
| Windows 实现 | `overlay_window.rs:square_off`；注入 shim 的建窗点：`boot_window.rs` / `clipboard_window.rs` / `launcher/window.rs` / `launcher/file_search/window.rs`（`plugin_view.rs` 明确**不**注入） |
| 依赖的 Windows 原语 | `DwmSetWindowAttribute`（`DWMWA_WINDOW_CORNER_PREFERENCE=DONOTROUND`、`DWMWA_BORDER_COLOR=NONE`）、`WebviewWindow::hwnd()` |
| 其它平台等价物 | macOS：`NSWindow.isOpaque=false` + `cornerRadius` + `titlebarAppearsTransparent`；Linux：X11 需 `_NET_WM_WINDOW_TYPE_*` 与合成器在场，Wayland 由 compositor 决定圆角 |
| 判据 | 三档 DPI（100% / 150% / 200%）下面板圆角与 CSS 一致、四角无 1px 透明缺口、Win10 上不因属性不支持而打不开 |

## 现状

`decorations(false)` + `transparent(true)` 让的只是**客户区像素**，不是窗口轮廓。Windows 11 的 DWM 仍会给顶层窗口裁一圈系统圆角（半径随 DPI 变）并画 1px 边框色。两套圆角并存 ⇒ 四角两条弧互相岔开。

代码里的解法是**把轮廓所有权收回来**：`DWMWCP_DONOTROUND` 关系统圆角、`DWMWA_BORDER_COLOR=NONE` 关边框色，**两条必须一起设**（只设前一条会留一圈灰线）。返回值一律忽略 —— 这两个属性 Win11 才认，Win10 上返回 `E_INVALIDARG`，硬解会让 Win10 用户打不开浮层。

配套事实：`-webkit-app-region: drag` 在 WebView2 里无效，标题栏拖动由 `bridge/local_channel.rs` 接管，不走 CSS。

## 缺口

- 非 Windows 上没有 `hwnd()`，`square_off` 整个调用点需要平台分派（现状是靠 `Cargo.toml` 的平台门控让它在别的 target 上编不到）。
- macOS 的圆角与阴影是 `NSWindow` 属性 + 分层内容，不是「关掉系统圆角」的思路 —— **语义是反的**，不能照搬判据。

## 备注

- 需求：T-307（浮层窗口 DWM 轮廓）。
- 参考：FerroUI `docs/porting/win32-platform.md`（218 KB）是本域最厚的现成资料，含 Mica/圆角/分层取舍。
- 踩坑史：这一域来回修过多轮（329/330），真因始终是「系统轮廓与 CSS 轮廓各画一套」，不是 CSS 圆角写错。判据要盯**四角像素**，不要盯截图观感。
