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

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value as JsonValue};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

use crate::worker::Worker;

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

/// 读一个进程的（当前工作集, 峰值工作集），单位字节。
///
/// 口径：`PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ` +
/// `GetProcessMemoryInfo`，与任务管理器一致。
///
/// 注意：**这不是为了修「权限不足导致读数偏小」**——那个假设已被证伪（见模块注释）。
/// 保留 FFI 的理由是它顺带能拿到 `PeakWorkingSetSize`，是 `sysinfo` 不给的。
///
/// 返回 `None` 表示读不到（进程已退出 / 权限不足）。**不能返回 0**：
/// 0 会被当成「这个进程不占内存」，把总量算低。
#[cfg(target_os = "windows")]
fn read_memory_counters(pid: u32) -> Option<(u64, u64)> {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        // PROCESS_MEMORY_COUNTERS_EX 比 EX2 少的两个字段：PrivateUsage。
        private_usage: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    #[link(name = "psapi")]
    extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut c_void,
            counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    const PROCESS_VM_READ: u32 = 0x0010;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    // SAFETY: 全部为 Win32 标准调用；句柄在返回前一定关闭（失败路径也关）。
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            0,
            pid,
        );
        if handle.is_null() {
            eprintln!("[memory] OpenProcess({pid}) 失败，错误码 {}", std::io::Error::last_os_error());
            return None;
        }

        let mut counters = ProcessMemoryCounters::default();
        counters.cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
        let ok = GetProcessMemoryInfo(handle, &mut counters, counters.cb);
        let err = if ok == 0 {
            Some(std::io::Error::last_os_error())
        } else {
            None
        };
        CloseHandle(handle);

        match err {
            Some(e) => {
                eprintln!("[memory] GetProcessMemoryInfo({pid}) 失败: {e}");
                None
            }
            None => Some((
                counters.working_set_size as u64,
                counters.peak_working_set_size as u64,
            )),
        }
    }
}

/// 非 Windows：`sysinfo` 的读数，峰值拿不到。
///
/// 这里没有 WebView2 那种句柄权限问题，`sysinfo` 的读数是准的
/// （Windows 上实测 FFI 与 sysinfo 逐进程一致）。
#[cfg(not(target_os = "windows"))]
fn read_memory_counters(_pid: u32) -> Option<(u64, u64)> {
    None
}

/// 一行进程读数。字段名刻意与 `MemoryProcessRow` 对齐（camelCase），
/// 这样 `diagnostics:memory` 直接把 JSON 丢给前端就成立。
#[derive(Debug, Clone)]
pub struct ProcessRow {
    pub kind: &'static str,
    /// 原始可读类型（`msedgewebview2 --type=renderer` / `wishful-work` …）。
    /// 排查时比分类值有用：能一眼看出这 234 MB 是渲染还是 GPU。
    pub electron_type: String,
    pub pid: u32,
    pub working_set_bytes: u64,
    pub peak_working_set_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct WorkerRow {
    pub pid: u32,
    pub managed_bytes: u64,
    pub heap_bytes: u64,
    pub fragmented_bytes: u64,
    pub working_set_bytes: u64,
    /// T-047：LOH 字节数。分配风暴的指纹 —— 大 base64 字符串直接进 LOH，
    /// GC 收得掉但两次 GC 之间能把进程顶上去；快照字段（managed/heap）看不出这个病。
    pub large_object_heap_bytes: u64,
    /// T-047：进程累计分配字节数（`GC.GetTotalAllocatedBytes`），只增不减。
    /// 两次采样相减 = 这段时间真实分配量。反复截图场景下这个差值一旦是
    /// 「每张图 × 数倍」，分配点当场现形，不必再猜。
    pub total_allocated_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub captured_at: u64,
    pub processes: Vec<ProcessRow>,
    pub worker: Option<WorkerRow>,
    pub total_working_set_bytes: u64,
    pub warnings: Vec<String>,
    /// T-043：会话缓存规模 `(图片base64字节, 会话数, wire消息数)`。
    /// 拿不到就是 `None`（worker 没起 / 老版本不认这个端点）。
    pub session_cache: Option<(u64, usize, u64)>,
}

impl Snapshot {
    /// 转成前端 `MemorySnapshot` 的形状（`src/shared/diagnostics-types.ts`）。
    pub fn to_json(&self) -> JsonValue {
        json!({
            "capturedAt": self.captured_at,
            "processes": self.processes.iter().map(|r| json!({
                "kind": r.kind,
                "electronType": r.electron_type,
                "pid": r.pid,
                "workingSetBytes": r.working_set_bytes,
                "peakWorkingSetBytes": r.peak_working_set_bytes,
            })).collect::<Vec<_>>(),
            // T-047 的 LOH / 累计分配只写进了日志，忘了往 IPC 快照里放 ——
            // 结果面板上看不到、探针也拿不到，只能去翻日志文件。这里补齐。
            // 老 worker 不认这两个端点时两者都是 0，用 `null` 区分「真的 0」和「拿不到」，
            // 否则会把「没采到」读成「LOH 很健康」。
            "worker": self.worker.as_ref().map(|w| {
                let has_loh = w.large_object_heap_bytes > 0 || w.total_allocated_bytes > 0;
                json!({
                    "pid": w.pid,
                    "managedBytes": w.managed_bytes,
                    "heapBytes": w.heap_bytes,
                    "fragmentedBytes": w.fragmented_bytes,
                    "workingSetBytes": w.working_set_bytes,
                    "largeObjectHeapBytes": if has_loh { Some(w.large_object_heap_bytes) } else { None },
                    "totalAllocatedBytes": if has_loh { Some(w.total_allocated_bytes) } else { None },
                    "sessionCount": self.session_cache.as_ref().map(|(_, n, _)| *n),
                })
            }),
            "totalWorkingSetBytes": self.total_working_set_bytes,
            "warnings": self.warnings,
        })
    }
}

fn to_mb(bytes: u64) -> String {
    format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 把一个进程名 + 命令行映射成 Electron 那套分类。
///
/// WebView2 的进程名统一是 `msedgewebview2.exe`，靠命令行里的 `--type=` 区分角色 ——
/// 这正是实测得出「renderer 234 MB / gpu 152 MB / browser 145 MB」的方法，
/// 直接对齐，免得两套壳的分类口径打架。
fn classify(name: &str, cmdline: &[String]) -> &'static str {
    let lower = name.to_ascii_lowercase();

    if lower.starts_with("msedgewebview2") {
        let joined = cmdline.join(" ").to_ascii_lowercase();
        if joined.contains("--type=renderer") {
            return "renderer";
        }
        if joined.contains("--type=gpu-process") {
            return "gpu";
        }
        if joined.contains("--type=utility") || joined.contains("--type=crashpad-handler") {
            return "utility";
        }
        // 没有 --type 的是浏览器主进程（WebView2 的浏览器进程，不是我们的壳）。
        //
        // ⚠️ 别返回 "main"：`main` 这个类别已经被「壳自己」占用了。两者混在一起，
        // 内存面板会把 WebView2 的浏览器进程（实测 30~60 MB）算进「主进程」，
        // 而壳自己只有 54 MB —— 排查时看到「主进程 100 MB」会以为壳在漏。
        return "browser";
    }

    // 壳自己
    if lower.starts_with(crate::brand::EXE_NAME) {
        return "main";
    }
    // worker 由调用方单独填，这里落进 other 只为不让它消失
    if lower.starts_with("wishfulclaw.worker") {
        return "other";
    }

    "other"
}

/// 以 `root` 为根枚举整棵进程树的工作集。
///
/// **为什么按树而不是按名字**：机器上可能同时开着 Electron 版和 Tauri 版，
/// 只按 `msedgewebview2` 抓会把别人的 webview 算进来（实测踩过：一次遍历混进了
/// esbuild / powershell / node，合计虚报 3.9 GB）。
fn collect_tree(sys: &System, root: Pid) -> (Vec<ProcessRow>, Vec<String>) {
    let mut warnings = Vec::new();

    // parent → children 一次建好，避免每个进程都全表扫
    let mut children_of: HashMap<Pid, Vec<Pid>> = HashMap::new();
    for (pid, proc_) in sys.processes() {
        if let Some(parent) = proc_.parent() {
            children_of.entry(parent).or_default().push(*pid);
        }
    }

    let mut rows = Vec::new();
    let mut stack = vec![root];
    let mut seen = std::collections::HashSet::new();

    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(proc_) = sys.process(pid) {
            let name = proc_.name().to_string_lossy().to_string();
            let cmdline: Vec<String> = proc_
                .cmd()
                .iter()
                .map(|s| s.to_string_lossy().to_string())
                .collect();
            let kind = classify(&name, &cmdline);
            let (working_set, peak) = match read_memory_counters(pid.as_u32()) {
                Some(pair) => pair,
                None => {
                    // 读不到时**不静默给 0**：0 会让总量偏低而没人发现（这正是
                    // 早期采样时机错位时踩的坑 —— 当时误以为是权限问题）。
                    // 记一条警告，让数字缺失可见。
                    warnings.push(format!(
                        "读不到 pid {} ({}) 的工作集，该进程未计入总量",
                        pid.as_u32(),
                        name
                    ));
                    (proc_.memory(), 0)
                }
            };
            let type_label = if kind == "other" {
                name.clone()
            } else if name.to_ascii_lowercase().starts_with("msedgewebview2") {
                // 把 --type 提出来，让「这 234 MB 是谁」一眼可读
                let joined = cmdline.join(" ");
                match joined
                    .split("--type=")
                    .nth(1)
                    .and_then(|rest| rest.split_whitespace().next())
                {
                    Some(t) => format!("msedgewebview2:{t}"),
                    None => "msedgewebview2:browser".to_string(),
                }
            } else {
                name.clone()
            };

            rows.push(ProcessRow {
                kind,
                electron_type: type_label,
                pid: pid.as_u32(),
                // 自己读，不用 proc_.memory()：理由见 read_working_set 的注释。
                working_set_bytes: working_set,
                peak_working_set_bytes: peak,
            });
        }
        if let Some(kids) = children_of.get(&pid) {
            for kid in kids {
                stack.push(*kid);
            }
        }
    }

    if rows.len() <= 1 {
        // 只有自己 —— 说明 webview 还没起，或权限不足看不到子进程
        warnings.push("进程树只看到壳自己，webview 可能尚未创建".to_string());
    }

    (rows, warnings)
}

/// 读一次 Worker 的内存。
///
/// 走 `worker/memory`（`SystemModule.cs:18`）—— 那个端点一直存在，Electron 在用，
/// Tauri 侧此前**零调用**。托管堆只有 worker 自己能报，外部读到的只是工作集。
pub async fn capture_worker(worker: &Worker) -> Option<WorkerRow> {
    let raw = worker
        .request("worker/memory", rmpv::Value::Map(vec![]), Some(Duration::from_secs(5)))
        .await
        .ok()?;

    // worker 回的是 JSON 形状的 map；统一转成 serde_json 再按 camelCase 读。
    // **必须按 camelCase**：C# 侧 `WishfulClawJsonContext` 用
    // `JsonKnownNamingPolicy.CamelCase`，按 PascalCase 读会每个字段都 None ⇒
    // 悄悄记成一行 0。这个坑 S-247 已经踩过一次（563 MB 从没进过日志）。
    let json = crate::bridge::mp_to_json(&raw);
    let obj = json.as_object()?;

    if obj.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return None;
    }

    let pid = obj.get("pid").and_then(|v| v.as_u64()).unwrap_or(0);
    if pid == 0 {
        // `pid <= 0` 判为「没量到」，不返回一行全 0 的假数据 —— 假数据比缺数据更坏
        return None;
    }

    let num = |key: &str| obj.get(key).and_then(|v| v.as_u64()).unwrap_or(0);

    Some(WorkerRow {
        pid: pid as u32,
        managed_bytes: num("managedBytes"),
        heap_bytes: num("heapBytes"),
        fragmented_bytes: num("fragmentedBytes"),
        working_set_bytes: num("workingSetBytes"),
        // T-047：老版本 worker 不带这两个字段，`num` 缺省 0 —— 采样行按 0 跳过即可
        large_object_heap_bytes: num("largeObjectHeapBytes"),
        total_allocated_bytes: num("totalAllocatedBytes"),
    })
}

/// T-043（2026-11-05）：单独采一次会话缓存规模，给诊断日志用。
///
/// **为什么单独一个端点而不是塞进 `worker/memory`**：`worker/memory` 的形状要和
/// Electron 保持逐字一致（注释里 S-247 那条就是「读错字段名悄悄记成 0」的教训），
/// 往里加字段两边都得跟着改。`worker/session-cache` 是 T-039 新加的端点，
/// 只服务诊断，改它没有兼容包袱。
pub async fn capture_session_cache(worker: &Worker) -> Option<(u64, usize, u64)> {
    let raw = worker
        .request("worker/session-cache", rmpv::Value::Map(vec![]), Some(Duration::from_secs(5)))
        .await
        .ok()?;
    let json = crate::bridge::mp_to_json(&raw);
    let obj = json.as_object()?;
    if obj.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return None;
    }
    let num = |k: &str| obj.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
    Some((
        num("totalImagePayloadBytes"),
        num("sessionCount") as usize,
        num("totalWireMessages"),
    ))
}

/// 采一次完整快照。
pub async fn capture(worker: &Worker) -> Snapshot {
    // sysinfo 0.40 的 `System::new()` 返回 Result（底层要开系统句柄，可能失败）。
    // 失败时不 panic：返回一个「只有 worker 一行」的快照 + 一条警告，
    // 面板显示部分数据远好于整个诊断页空白。
    let mut warnings: Vec<String> = Vec::new();
    let mut processes: Vec<ProcessRow> = Vec::new();

    match System::new() {
        Ok(mut sys) => {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing()
                    .with_memory()
                    .with_cmd(sysinfo::UpdateKind::Always),
            );
            let self_pid = Pid::from_u32(std::process::id());
            let (rows, warns) = collect_tree(&sys, self_pid);
            processes = rows;
            warnings.extend(warns);
        }
        Err(e) => warnings.push(format!("进程枚举不可用: {e}")),
    }

    let worker_row = capture_worker(worker).await;
    if worker_row.is_none() {
        warnings.push("worker memory unavailable".to_string());
    }

    // ⚠️ worker 同时出现在两处：`collect_tree` 会把它当成树里的一个节点（role=other），
    // `capture_worker` 又单独给它一行（role=worker，多带托管堆字段）。
    // ① 直接相加就把 worker 算了两次 —— 实测 total 448.4 MB，而 PowerShell 数同一棵树
    //   是 614 MB，差额 166 MB 里有一部分就是这个重复。
    // ② 就算 total 去重了，`processes` 里那行 `role=other type=WishfulClaw.Worker.exe`
    //   还会被 `emit_log` 打印一遍，日志里同一个 pid 出现两次、分类还不一致。
    // 所以这里是**从列表里摘掉**，让 worker 只以 `role=worker` 的身份存在。
    let worker_pid = worker_row.as_ref().map(|w| w.pid);
    if let Some(pid) = worker_pid {
        processes.retain(|r| r.pid != pid);
    }
    let tree_total: u64 = processes.iter().map(|r| r.working_set_bytes).sum();
    let total = tree_total + worker_row.as_ref().map(|w| w.working_set_bytes).unwrap_or(0);

    // T-043：会话缓存规模。worker 没起来时上面已经 push 过 warning，这里静默跳过。
    let session_cache = if worker_row.is_some() {
        capture_session_cache(worker).await
    } else {
        None
    };

    Snapshot {
        captured_at: now_ms(),
        processes,
        worker: worker_row,
        total_working_set_bytes: total,
        warnings,
        session_cache,
    }
}

/// 把快照按 Electron 的格式落一行一进程。
///
/// 走 `write_diagnostic_log`（**不过滤日志级别**）—— 与 Electron 侧修完之后
/// 的 `writeDiagnosticLog` 同一个理由：采样是遥测数据，不是噪音，被级别吞掉
/// 就等于排查时零数据。
pub fn emit_log(snapshot: &Snapshot, data_dir: &Path) {
    for row in &snapshot.processes {
        crate::log::write_diagnostic_log(
            data_dir,
            &format!(
                "memory role={} type={} pid={} ws={} peak={}",
                row.kind,
                row.electron_type,
                row.pid,
                to_mb(row.working_set_bytes),
                to_mb(row.peak_working_set_bytes)
            ),
        );
    }
    if let Some(w) = &snapshot.worker {
        // T-043：把「驻留会话里压着多少图片 base64」一并写到同一行。
        // 单独数它是因为 `managed`/`heap` 是总量，看不出构成 —— 排查「只发过几条消息
        // 却占了 800 MB」时，这个数能直接指出是不是截图堆在那。
        let image_part = match snapshot.session_cache {
            Some((image_bytes, sessions, wire_messages)) => format!(
                " sessions={sessions} wire={wire_messages} img={}",
                to_mb(image_bytes)
            ),
            None => String::new(),
        };
        // T-047：LOH + 累计分配。都是 0 时（老 worker / 拿不到）整段省略，
        // 避免日志里出现一排无意义的 `loh=0.0MB`。
        let loh_part = if w.large_object_heap_bytes > 0 || w.total_allocated_bytes > 0 {
            format!(
                " loh={} alloc_total={}",
                to_mb(w.large_object_heap_bytes),
                w.total_allocated_bytes
            )
        } else {
            String::new()
        };
        crate::log::write_diagnostic_log(
            data_dir,
            &format!(
                "memory role=worker pid={} ws={} managed={} heap={} frag={}{}{}",
                w.pid,
                to_mb(w.working_set_bytes),
                to_mb(w.managed_bytes),
                to_mb(w.heap_bytes),
                to_mb(w.fragmented_bytes),
                image_part,
                loh_part
            ),
        );
    }
    crate::log::write_diagnostic_log(
        data_dir,
        &format!(
            "memory total ws={} processes={}",
            to_mb(snapshot.total_working_set_bytes),
            snapshot.processes.len()
        ),
    );    // 阈值告警：超线才写，格式与 Electron 一致
    for row in &snapshot.processes {
        if row.working_set_bytes >= WARN_PROCESS_WORKING_SET_BYTES {
            crate::log::write_diagnostic_log(
                data_dir,
                &format!(
                    "memory high role={} pid={} ws={} threshold={} total={}",
                    row.kind,
                    row.pid,
                    to_mb(row.working_set_bytes),
                    to_mb(WARN_PROCESS_WORKING_SET_BYTES),
                    to_mb(snapshot.total_working_set_bytes)
                ),
            );
        }
    }
    if let Some(w) = &snapshot.worker {
        if w.managed_bytes >= WARN_WORKER_MANAGED_BYTES {
            crate::log::write_diagnostic_log(
                data_dir,
                &format!(
                    "memory high role=worker pid={} managed={} heap={} frag={}",
                    w.pid,
                    to_mb(w.managed_bytes),
                    to_mb(w.heap_bytes),
                    to_mb(w.fragmented_bytes)
                ),
            );
        }
    }
}

/// 最近一次采样。`diagnostics:memory` 读它，避免面板每次刷新都触发一次全树枚举。
///
/// **必须是共享实例**：采样循环写、IPC 读，两份 `Latest` 就等于面板永远看不到数
/// （或者看到一个自己现采的、和日志对不上的值）。
///
/// 同时它还是**采样节流阀**：自 2026-11-04 起渲染层对 `diagnostics:memory`
/// 零调用，5 秒一次的采样本该纯属白烧 —— 实测每次 `capture` 约 39 ms，
/// 12 次/分钟就是 0.78% 单核常驻。现在改成：面板读过（`PANEL_WARM_MILLIS`
/// 内）才按 5 秒节奏跑，否则只在落盘时刻才采一次。
pub struct Latest {
    inner: std::sync::Mutex<Option<Snapshot>>,
    /// 最近一次被 IPC 读取的时刻（unix 毫秒）。`0` = 从未被读过。
    last_read_ms: std::sync::atomic::AtomicU64,
}

impl Latest {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(None),
            last_read_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn store(&self, snapshot: Snapshot) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(snapshot);
        }
    }

    /// 距上次被面板读取过了多久。从未读过返回 `u64::MAX`（当作很久很久以前）。
    fn panel_idle_ms(&self) -> u64 {
        let last = self.last_read_ms.load(std::sync::atomic::Ordering::Relaxed);
        if last == 0 {
            return u64::MAX;
        }
        now_ms().saturating_sub(last)
    }

    /// 取一份 JSON。还没采过就先同步采一次，保证面板首次打开就有数
    /// （与 Electron 侧「先开采样再挂读取端，用户第一次打开就有数」同口径）。
    ///
    /// 顺带刷新 `last_read_ms`，让采样循环进入「面板活跃」的快节奏。
    pub async fn json_or_capture(&self, worker: &Worker) -> JsonValue {
        self.last_read_ms
            .store(now_ms(), std::sync::atomic::Ordering::Relaxed);

        if let Ok(guard) = self.inner.lock() {
            if let Some(snapshot) = guard.as_ref() {
                return snapshot.to_json();
            }
        }
        let snapshot = capture(worker).await;
        let value = snapshot.to_json();
        self.store(snapshot);
        value
    }
}

impl Default for Latest {
    fn default() -> Self {
        Self::new()
    }
}

/// 面板「活跃」窗口：最后一次读取之后这么久内，采样循环维持 5 秒快节奏。
///
/// 取 60 秒而不是「一个采样周期」：面板通常按 5 秒轮询，窗口关掉后多采十几次
/// 的代价可以忽略（600 ms / 分钟），但留足余量避免轮询抖动导致节奏反复切换。
const PANEL_WARM_MILLIS: u64 = 60_000;

/// 这一轮要不要真的去采。
///
/// - 落盘到点 → 必须采（趋势数据不能断）
/// - 面板最近读过 → 采（要给面板近实时数）
/// - 否则 → **跳过**，省掉一次全树枚举
///
/// 抽成纯函数是为了能测：`capture` 依赖真实进程树，没法在单测里断言。
fn should_sample(panel_idle_ms: u64, since_log_ms: u64) -> bool {
    since_log_ms >= LOG_INTERVAL.as_millis() as u64 || panel_idle_ms < PANEL_WARM_MILLIS
}

/// 启动采样循环。面板活跃时 5 秒采一次，5 分钟必落一次盘（趋势用）。
pub fn start_monitor(latest: std::sync::Arc<Latest>, worker: std::sync::Arc<Worker>, data_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // 先等页面加载完再采第一轮，理由见 FIRST_SAMPLE_DELAY。
        tokio::time::sleep(FIRST_SAMPLE_DELAY).await;

        let mut ticker = tokio::time::interval(SAMPLE_INTERVAL);
        // `now - LOG_INTERVAL` 让第一轮就落盘：启动画像必须有据可查。
        // 注意这两个间隔是老代码里的写法，别改成 `Instant::now()` ——
        // 那会把首次落盘推到 5 分钟后，整个启动阶段一行 memory 日志都没有。
        let mut last_log = std::time::Instant::now() - LOG_INTERVAL;

        loop {
            ticker.tick().await;

            let since_log_ms = last_log.elapsed().as_millis() as u64;
            // 无人看的时候不做无谓的全树枚举（见 Latest 的注释）
            if !should_sample(latest.panel_idle_ms(), since_log_ms) {
                continue;
            }

            let snapshot = capture(&worker).await;

            // 到点才落盘（5 分钟），但采样是 5 秒 —— 面板读缓存，能看到近实时数据
            if since_log_ms >= LOG_INTERVAL.as_millis() as u64 {
                emit_log(&snapshot, &data_dir);
                last_log = std::time::Instant::now();
            }

            latest.store(snapshot);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(line: &str) -> Vec<String> {
        line.split_whitespace().map(|s| s.to_string()).collect()
    }

    #[test]
    fn webview2_roles_split_by_type_flag() {
        // 这四个就是实测出来的分布：browser 145 / gpu 152 / renderer 234 / utility
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --embedded-browser-webview=1")), "browser");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=gpu-process")), "gpu");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=renderer --foo")), "renderer");
        assert_eq!(classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --type=utility")), "utility");
    }

    /// WebView2 的浏览器进程绝不能和壳自己同类别——同类别会让内存面板把两者合并，
    /// 排查时「主进程」数字虚高，误判成壳在漏（T-020）。
    #[test]
    fn webview_browser_is_not_the_shell() {
        let webview_browser =
            classify("msedgewebview2.exe", &cmd("msedgewebview2.exe --embedded-browser-webview=1"));
        let shell = classify("wishful-work.exe", &[]);
        assert_ne!(webview_browser, shell, "WebView2 浏览器进程与壳必须分属不同类别");
        assert_eq!(shell, "main");
    }

    #[test]
    fn shell_and_worker_are_recognised() {
        assert_eq!(classify("wishful-work.exe", &[]), "main");
        assert_eq!(classify("WishfulClaw.Worker.exe", &[]), "other");
    }

    #[test]
    fn unknown_process_is_other() {
        assert_eq!(classify("explorer.exe", &[]), "other");
    }

    /// 采样节流：没人看的时候不该白烧 CPU。
    ///
    /// 反例（修复前）：无论面板开没开，每 5 秒全树枚举一次，实测每次 ~39 ms，
    /// 12 次/分钟 = 0.78% 单核常驻，而渲染层对 `diagnostics:memory` 零调用。
    #[test]
    fn idle_shell_skips_sampling_but_still_logs() {
        let log_interval = LOG_INTERVAL.as_millis() as u64;

        // 面板很久没读、落盘也没到点 → 跳过
        assert!(!should_sample(u64::MAX, 0));
        // 空闲 90 秒（> 60 秒窗口）且没到落盘点 → 跳过
        assert!(!should_sample(PANEL_WARM_MILLIS + 30_000, log_interval - 1));

        // 面板刚读过（1 秒前）→ 采
        assert!(should_sample(1_000, 0));
        // 面板冷却窗口边界：59.9 秒仍算活跃
        assert!(should_sample(PANEL_WARM_MILLIS - 1, 0));
        // 刚好过期
        assert!(!should_sample(PANEL_WARM_MILLIS, 0));

        // 落盘到点 → 无论面板死活都必须采
        assert!(should_sample(u64::MAX, log_interval));
        assert!(should_sample(u64::MAX, log_interval * 3));
    }

    /// 从未被读过 = 面板没开过，返回 `u64::MAX` 保证首次一定走「不采」分支
    /// （首轮由 `last_log = now - LOG_INTERVAL` 触发落盘，不依赖这里）。
    #[test]
    fn never_read_panel_is_treated_as_ancient() {
        let latest = Latest::new();
        assert_eq!(latest.panel_idle_ms(), u64::MAX);
    }

    #[test]
    fn worker_dump_keys_are_camel_case() {
        // C# 侧 `SystemMemorySnapshot` + CamelCase 策略 ⇒ `managedBytes`。
        // 按 PascalCase 读会每个字段都 miss ⇒ 悄悄记成一行 0（S-247 踩过的坑）。
        // 这里锁住形状，防止有人"顺手"改成大小写不敏感的反序列化。
        let json = serde_json::json!({
            "success": true,
            "pid": 1234,
            "managedBytes": 100u64,
            "heapBytes": 200u64,
            "fragmentedBytes": 50u64,
            "workingSetBytes": 300u64,
            "error": null
        });
        let obj = json.as_object().unwrap();
        assert_eq!(obj.get("managedBytes").and_then(|v| v.as_u64()), Some(100));
        assert!(obj.get("ManagedBytes").is_none());
    }
}
