# 13 Agent 桌面执行器（C# 侧系统调用）

| 项 | 内容 |
|---|---|
| 归属层 | C# runtime（`.NET 11`，AOT） |
| 状态 | `需重写` |
| Windows 实现 | `AgentRuntimeDesktopExecutor.Windows.cs`（`user32.dll` / `dwmapi.dll`）、`Tools/ShellTools/ShellExecuteTool.ShellResolution.cs`（`kernel32.dll`） |
| 依赖的 Windows 原语 | `DllImport("user32.dll")`（前台窗口/SendInput 一类）、`DllImport("dwmapi.dll")`、`DllImport("kernel32.dll")`（shell 解析） |
| 其它平台等价物 | 文件命名已经是 `.Windows.cs` 后缀，天然可扩成 `.Mac.cs` / `.Linux.cs`；.NET 11 本身跨平台 |
| 判据 | 非 Windows 平台上**编译不引 user32/dwmapi**，且工具回执是「本平台不支持该操作」而不是 `DllNotFoundException` 抛到模型脸上 |

## 现状

好消息：C# 侧 Windows 着力点**只有两个文件**（全仓 `DllImport` / `Microsoft.Win32` 扫描结果）。七层架构本身与平台无关，Worker 是纯 IPC 宿主。

坏消息：这两处恰好在 Agent 能直接调到的路径上 —— 桌面执行器与 shell 解析。非 Windows 上 `DllImport` 在**调用时**才炸，`DllNotFoundException` 会作为工具异常回给模型，等于让模型看见一段它读不懂的堆栈。

## 缺口

- 缺「平台能力声明」：工具注册时应按平台过滤（不支持的桌面操作干脆不出现在工具表里），而不是运行时抛。
- AOT 下不能用反射探测平台，必须走条件编译或显式注册表（与 AGENTS.md「AOT 编译规范」第 1、2 条一致）。

## 备注

- 相关约束见 AGENTS.md「AOT 编译规范」。
- 这一条与 06（截图与输入注入）是**同一能力的两个入口**：壳侧 Rust 一套、Agent 工具侧 C# 一套，改动时要成对看。
