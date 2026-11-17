# 05 剪贴板与剪贴板历史面板

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `门控待归位`（读写库）+ `已实现(Win)`（历史面板） |
| Windows 实现 | `clipboard.rs`（写回并复查前台）、`clipboard_window.rs`（面板 + `GetClipboardSequenceNumber` 闸）、`clipboard_image.rs`（图片解码）、`arboard` |
| 依赖的 Windows 原语 | `GetClipboardSequenceNumber`、`SetForegroundWindow` + `GetForegroundWindow` + `IsWindow`、`SendInput`（合成粘贴） |
| 其它平台等价物 | 读写：`arboard` 已跨平台（linux 走 X11/Wayland 协议）；抢焦点：mac 用 `NSApp.activate`，Wayland 下**客户端无法自我提权焦点** |
| 判据 | 大图复制不卡壳、不把用户的 `Ctrl+V` 吃掉、双击条目能粘贴进主窗口输入框并让面板自行收起 |

## 现状

三个真实约束，都在注释里写死了：

1. **序列号闸**：面板只在 `GetClipboardSequenceNumber()` 变化时刷新 —— 纯读内核计数器、**不碰剪贴板锁**。这是「轮询把用户 Ctrl+V 吃掉」那个 bug 的修复关键。
2. **前台复查**：`SetForegroundWindow` 返回成功也可能是假成功（前台锁），必须紧接着复查前台真的变了。这一步是决定性的。
3. **面板自收起 + 粘贴落到输入框**是闭环判据，历史上三修才过：先是双击无反应，再是粘贴成功但面板不隐藏。

`arboard` 与 `image` 目前躺在 `[target.'cfg(windows)'.dependencies]` 里（见 04 的缺口），属误锁。

## 缺口

- 面板窗口本身依赖 `hwnd()` 与 DWM 轮廓（01），非 Windows 要整体重写。
- Wayland 的焦点提权限制会让「唤出面板 → 自动粘贴」这条链断掉，需要明确的降级策略（例如改为只在面板内提示「已复制」）。这是**产品行为差异**，不是纯技术适配。

## 备注

- 需求：T-174（全局快捷键）、T-175 / T-176、T-266（序列号闸）、T-329/T-330（面板圆角与透明）。
- `clipboard_image.rs` 一半是纯解码（可单测），一半碰窗口与剪贴板锁（只能真机验）—— 拆分口径已在文件头写明。
