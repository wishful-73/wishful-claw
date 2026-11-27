//! 内存观测（对齐 Electron 侧 `src/main/diagnostics/memory-monitor.ts`，S-247）。
//!
//! ## 为什么 Tauri 壳必须自己做这件事
//!
//! Electron 侧的 `app.getAppMetrics()` 能一次拿到主/渲染/GPU/utility 全部进程的
//! 工作集；Tauri 壳没有等价 API —— WebView2 的进程是 **WebView2 Runtime 自己管的**，
//! 壳拿不到它们的句柄列表。实测 Tauri 树是「1 壳 + 1 worker + 5 个 webview2」，
//! 而其中 72% 的内存在 webview2 上，恰恰是壳最看不见的那部分。
//!
//! 所以这里的做法是**按进程树枚举**：以自己为根，向下找所有后代，
//! 用 `sysinfo` 读每个进程的工作集。这样 webview2 也能被算进来。
//!
//! ## 口径必须与 Electron 一致
//!
//! - 单位：**字节**（Electron 报 KB，`memory-shape.ts` 里换成字节；这里源头就是字节）
//! - 分类：`main` / `renderer` / `gpu` / `utility` / `other`
//! - Worker 单独一行，走 `worker/memory` 端点（不要在这里重算 —— 托管堆只有
//!   worker 自己知道，外部读到的只是工作集）
//! - 落盘：5 分钟一次，格式 `memory role=... pid=... ws=...`
//!
//! ## 已知局限（写清楚，免得后面误判）
//!
//! **曾经误判过的坑：读数偏小 ≠ 权限问题。**
//!
//! 早期观察到壳读渲染进程 55 MB、PowerShell 读同一 PID 191 MB，当时归因为
//! 「`sysinfo` 用 `PROCESS_QUERY_INFORMATION` 权限不够，`WorkingSetSize` 偏小」，
//! 还照着这个结论写了自声明的 `GetProcessMemoryInfo` 去换权限。
//!
//! **那个结论是错的。** 真因是**采样时机**：监控在 `主窗口已创建` 之后 56 ms 就采了
//! 第一轮，此刻渲染进程还在解析 JS，工作集本来就是 50 MB 量级，20 秒后才涨到 190 MB。
//! 拿加载中的瞬时值去比稳态值，怎么比都差三倍。
//!
//! 实测对照（`TEMP-DUAL-PROBE`，同一轮采样同时读 FFI 与 `sysinfo`，验完已删）：
//!
//! | 进程 | PowerShell | FFI | sysinfo |
//! |---|---|---|---|
//! | renderer | 191.2 MB | 192.3 MB | 192.3 MB |
//! | browser | 139.4 MB | 139.7 MB | 139.7 MB |
//! | gpu | 94.2 MB | 114.8 MB | 114.8 MB |
//! | shell | 55.8 MB | 55.7 MB | 55.6 MB |
//!
//! 三个来源同量级，`sysinfo` 与 FFI 逐进程一致。所以**权限不是问题**。
//!
//! 现在的代码仍保留 FFI 版本（`read_working_set`），因为它顺带拿到了
//! `PeakWorkingSetSize` 的路径、且不依赖 `sysinfo` 的语义变化；但不要
//! 再在注释/文档里把「偏小」归因为权限 —— 那是采样时机的锅，`FIRST_SAMPLE_DELAY`
//! 才是真正的修复。
//!
//! **峰值**（`peakWorkingSetBytes`）现在读的是 `PeakWorkingSetSize` ——
//! 它是「进程出生至今的最高水位」，**不是**本轮采样的高水位。用途是判断
//! 「曾经冲高过然后回落」，不能用来画曲线。要画曲线用 `workingSetBytes`。

use std::time::Duration;

/// 首轮采样前的等待。
///
/// 窗口 `build()` 返回 ≠ 页面加载完。实测：`主窗口已创建` 与首轮采样只隔 56 ms，
/// 此刻 WebView2 渲染进程才 50 MB（还在解析 JS），而 20 秒后稳定在 190 MB。
/// 首轮数据落盘后 5 分钟不重写，等于拿一个加载中的半成品当基线。
///
/// 8 秒是按实测冷启动到首屏可交互留的余量：太短抓不到稳定值，太长面板空窗。
pub const FIRST_SAMPLE_DELAY: Duration = Duration::from_secs(8);

/// 采样间隔。与 Electron 的 `MEMORY_SAMPLE_INTERVAL_MS` 保持一致（5s），
/// 目的是让两套壳的时间序列能直接叠在一起比。
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(5);
/// 落盘间隔。Electron 是 5 分钟 —— 低频是为了不淹掉真正有用的日志。
pub const LOG_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// 单进程工作集越过 1.5 GB 记一次 Warn，与 `memory-shape.ts` 同阈值。
pub const WARN_PROCESS_WORKING_SET_BYTES: u64 = 1_536 * 1024 * 1024;
/// Worker 托管堆越过 800 MB —— 托管堆才是真泄漏的指纹，工作集含未归还碎片。
pub const WARN_WORKER_MANAGED_BYTES: u64 = 800 * 1024 * 1024;


mod capture;
mod counters;
mod monitor;
mod report;
mod tree;

// 对外只有这两样：采样循环的入口和「最近一次快照」的共享句柄。
// `capture` / `emit_log` / `Snapshot` 只在本模块内部（含 `monitor`）用，
// 因此是 `pub(super)` —— 挂成 `pub` 只会换来一串 unused 警告。
pub use monitor::{start_monitor, Latest};

#[cfg(test)]
mod tests;
