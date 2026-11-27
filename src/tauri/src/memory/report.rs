//! 采样落盘与告警阈值（T-239）。
//!
//! ## 为什么走 `write_diagnostic_log`
//!
//! **不过滤日志级别**。与 Electron 侧修完之后的 `writeDiagnosticLog` 同一个理由：
//! 采样是遥测数据，不是噪音，被级别吞掉就等于排查时零数据。
//!
//! ## 阈值只报不拦
//!
//! 超线只写一行 `memory high ...`，不触发任何回收动作。工作集含未归还碎片，
//! 真正的泄漏指纹是 worker 的托管堆（`managed`），别拿工作集去判泄漏。

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use super::capture::Snapshot;
use super::{WARN_PROCESS_WORKING_SET_BYTES, WARN_WORKER_MANAGED_BYTES};

pub(super) fn to_mb(bytes: u64) -> String {
    format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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
