//! 快照采集与形状转换（T-239）。
//!
//! ## 托管堆只能问 worker
//!
//! `worker/memory` 端点（`SystemModule.cs:18`）一直存在、Electron 在用、Tauri 侧
//! 此前**零调用**。托管堆只有 worker 自己能报，外部读到的只是工作集。
//!
//! ## 字段名必须 camelCase
//!
//! C# 侧 `WishfulClawJsonContext` 用 `JsonKnownNamingPolicy.CamelCase`，按 PascalCase
//! 读会每个字段都 `None` ⇒ **悄悄记成一行 0**。这个坑 S-247 已经踩过一次
//! （563 MB 从没进过日志）。`memory/tests.rs` 里 `worker_dump_keys_are_camel_case`
//! 就是钉住这个形状的。
//!
//! ## worker 只能出现一次
//!
//! `collect_tree` 会把 worker 当成树里的一个节点（role=other），`capture_worker`
//! 又单独给它一行（role=worker，多带托管堆字段）。直接相加就把 worker 算了两次 ——
//! 实测 total 448.4 MB，PowerShell 数同一棵树是 614 MB，差额里有一部分就是重复。
//! 所以这里**从列表里摘掉**，让 worker 只以 `role=worker` 的身份存在。

use std::time::Duration;

use serde_json::{json, Value as JsonValue};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

use crate::worker::Worker;

use super::report::now_ms;
use super::tree::{collect_tree, ProcessRow};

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
