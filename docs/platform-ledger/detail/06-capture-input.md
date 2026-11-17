# 06 屏幕截图与输入注入

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `已实现(Win)` |
| Windows 实现 | `desktop/capture.rs`（`BitBlt` → `GetDIBits` → PNG）、`desktop/capture/enumerate.rs`（屏幕枚举）、`desktop/input.rs`（鼠标键盘注入） |
| 依赖的 Windows 原语 | `BitBlt` / `GetDIBits`（GDI）、`EnumDisplayMonitors` / `GetMonitorInfoW`、`GetDpiForMonitor`、`SendInput`（`MOUSEEVENTF_VIRTUALDESK`） |
| 其它平台等价物 | macOS：`CGDisplayCreateImage` + `CGEventPost`（需「屏幕录制」与「辅助功能」两项授权）；Linux：X11 `XGetImage` + `XTestFakeInput`；Wayland 需 `xdg-desktop-portal`（截图）与 `libei`（注入），权限模型完全不同 |
| 判据 | 多屏 + 三档 DPI 下坐标不偏、截图是物理像素（`imageScale` 恒为 1）、锁屏/安全桌面时**明确报错**而不是静默乱点 |

## 现状

设计上刻意用 `BitBlt` 而不是 `CapturePreview`：一条路同时覆盖「整个虚拟屏」与「某个窗口」，少一套 COM 流 + 异步回执。`desktop/mod.rs` 写着三条口径：截图宽度 = 物理像素；屏幕边界一律用物理像素校验；`SendInput` 绝对坐标归一化到 0~65535。`UIPI` / 锁屏 / 安全桌面下 `SendInput` 会被拒，代码选择**显式报「只被接受 n/m 条」**，这比伪造一个成功强。

## 缺口

- 这一域在 mac/linux 上**不是翻译，是换模型**：授权弹窗（mac 两个、Wayland 两个 portal）是产品流程的一部分，得单独设计交互。
- Wayland 下「读屏」与「注入」都需要用户在系统层逐次授权，无法做到 Windows 那种静默可用。

## 备注

- 需求：T-037（桌面能力）、T-239（拆分超 500 行 + FFI 口径）。
- 测试口径：`desktop/tests.rs` 里真跑一遍 `BitBlt → DIB → PNG → 落盘`；碰真实鼠标键盘的用例标 `#[ignore]`。
