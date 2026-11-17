# 09 内存与进程观测

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `需重写` |
| Windows 实现 | `memory/counters.rs:read_memory_counters`、`memory/*`、`boot_services.rs`、`webview_watch.rs`、`sysinfo` |
| 依赖的 Windows 原语 | `GetProcessMemoryInfo`（`PROCESS_MEMORY_COUNTERS_EX`，取 `PeakWorkingSetSize`）、`OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION\|PROCESS_VM_READ)`、WebView2 五进程模型 |
| 其它平台等价物 | mac `task_info` / `mach_vm_region`；linux 读 `/proc/<pid>/status` 的 `VmHWM`。进程模型不同：WKWebView 是 WebContent + Networking + GPU，WebKitGTK 是 WebKitWebProcess |
| 判据 | 壳自身与渲染进程读数与任务管理器 / 活动监视器**同量级**；读不到时返回 `None` 而不是 0；首轮采样不在渲染进程解析 JS 期间 |

## 现状

`counters.rs` 的模块头是一份纠错记录，值得照抄口径：

- 早先观测到「壳读渲染进程 55 MB，PowerShell 读 191 MB」，归因为权限不足，照着这个错误结论写了自声明 FFI。**真因是采样时机** —— 监控在主窗口创建后 56 ms 就采第一轮，那一刻 JS 还在解析，20 秒后才涨到 190 MB。
- 实测对照（同一轮同时读 FFI 与 `sysinfo`）：renderer 192.3 / 192.3、browser 139.7 / 139.7、shell 55.7 / 55.6 —— 三个来源同量级，**权限不是问题**。
- 保留 FFI 的唯一理由是顺带能拿 `PeakWorkingSetSize`（`sysinfo` 不给）。
- `read_memory_counters` **不能返回 0** —— 0 会被当成「不占内存」，把总量算低。

## 缺口

- 进程模型差异是结构性的：面板现在按 browser / GPU / network / storage / renderer 五个固定角色展示，换引擎后角色对不上，UI 分组要重设计。
- `PeakWorkingSetSize` 在 mac/linux 上要换 API，`sysinfo` 的跨平台字段覆盖情况未核（写 `待评估` 时须注明查过 `sysinfo 0.40` 的 feature 列表）。

## 备注

- 需求：T-239（FFI 与拆分）、诊断面板相关需求见 `shared/diagnostics-types.ts`（注释明确了 main / worker / browser 三方必须分开统计）。
