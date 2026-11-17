# 04 全局快捷键与低级键盘钩子

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `门控待归位`（插件部分）+ `已实现(Win)`（低级钩子部分） |
| Windows 实现 | `shortcut_hook.rs:SetWindowsHookExW(WH_KEYBOARD_LL)`、`shortcuts.rs`（回退路径）、`tauri-plugin-global-shortcut` |
| 依赖的 Windows 原语 | `SetWindowsHookExW` + `GetMessageW` 消息循环、`KBDLLHOOKSTRUCT`（过滤 `LLKHF_INJECTED`）、`SendInput`、`GetAsyncKeyState` |
| 其它平台等价物 | 插件本身支持 mac/linux；mac 需「辅助功能」授权且 `Cmd` 组合有系统占用；Wayland 下全局快捷键需 compositor 协议支持，普遍受限 |
| 判据 | 设置页录入 `Alt+Space` 后唤出的是我们的面板**而不是系统菜单**；宿主不支持时给出明确提示而非静默不生效 |

## 现状

两套机制并存：

1. **`tauri-plugin-global-shortcut`** —— 常规组合键（如 `Ctrl+Shift+V`），必须在 builder 阶段注册，漏了 `app.global_shortcut()` 直接 panic。
2. **低级键盘钩子**（`shortcut_hook.rs`）—— 用来抢 `Alt+Space`、`Ctrl+Space` 这类会被系统先吃掉的组合。细节：钩子线程必须有消息循环，否则钩子装了不生效；必须过滤 `LLKHF_INJECTED`，否则自己 `SendInput` 合成修饰键 KEYUP 会进逻辑形成死循环。
3. **回退路径** —— 安全软件可能拦 `SetWindowsHookExW`，`shortcuts.rs` 保留插件路径兜底。

## 缺口

- `Cargo.toml` 第 113 行 `[target.'cfg(windows)'.dependencies]` 区块里同时放了 `windows-registry`（真 Windows 专属）、`tauri-plugin-global-shortcut`、`arboard`、`image`（**后三个本来就是跨平台的**）。把后三个挪回 `[dependencies]` 是零风险改动，也是「跨平台第一天」的活。
- 低级钩子这一整套在 mac/linux 上没有对等物，属于 `需重写`：mac 走 `CGEventTap`（同样要授权），linux X11 走 `XGrabKey`，Wayland 基本无解。

## 备注

- 需求：快捷键设置页录入 `Alt+Space` 只记到空格（配置解析层丢修饰键）已单独立过需求，与本条的平台问题**不是同一件事**。
- 判据的反面案例已经出现过：录入了组合但弹出的是系统菜单 —— 那是钩子没接管，不是配置没存。
