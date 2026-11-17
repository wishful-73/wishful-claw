# 07 Shell 集成（打开 / 图标 / 文件搜索）

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `已实现(Win)`；文件搜索一项属 `不适用`（见 [waivers](../waivers.md)） |
| Windows 实现 | `launcher/launch.rs`（`ShellExecuteW`）、`launcher/icons.rs`（`SHGetFileInfoW`）、`launcher/es/*`（`es.exe` 子进程） |
| 依赖的 Windows 原语 | `ShellExecuteW`（`.lnk` / `.exe` / `ms-settings:`）、`SHGetFileInfoW` + HICON 释放约定、`es.exe`（第三方 Everything 命令行） |
| 其它平台等价物 | 打开：mac `NSWorkspace.open`、linux `xdg-open` / GIO；图标：mac `NSWorkspace.icon(forFile:)`、linux `GIO` 的 `gio-2.0` content type 图标 |
| 判据 | `.lnk` 等价于双击（不是「用记事本打开」）、图标与系统一致、失败时拿到真实 code 而不是「成功」 |

## 现状

三条分工写在模块头里：

- `.lnk` / `.exe` / `ms-settings:` → `ShellExecuteW`（等价双击）；
- **不用 `Command::new`** —— `.lnk` 不是可执行映像，只有交给 shell 才是双击语义；
- 图标走 shell 解析（认文件关联），所以 `.psd` 会给 PS 的图标，与资源管理器一致。

`ShellExecuteW` 返回值 > 32 才算成功，两边口径一致（成功只说明「shell 接了活」）。

## 缺口

- 文件搜索整块绑在 Everything 上：自动探测 `everything_exe_path`、手选校验文件名必须是 `everything` / `everything64`、取数走 `es.exe`。**没有跨平台等价物**，已单独立豁免。
- `SHGetFileInfoW` 是 shell 层功能，非 Windows 上没有「文件关联图标」这套概念（linux 有 MIME 图标但语义更弱）。

## 备注

- 需求：T-175（快捷启动）、T-176（Everything 槽位 + 结果图标）。
- 若将来跨平台，正确做法是**按平台各写一份 launcher 后端**，而不是在 `launch.rs` 里加 if。
