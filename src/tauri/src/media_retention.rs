//! 媒体文件老化清理（T-597）。
//!
//! `{dataRoot}` 下四个「只写不删」的根：`images/`（聊天图 + 生成图）、
//! `screenshots/`、`media/`（音频等）、`clipboard-images/`。这一层按**文件 mtime**
//! 老化，**不看目录名** —— 老数据是平铺的（`clipboard-images/abc.png`）、新的按月分
//! 目录（`clipboard-images/2026-12/abc.png`），两种形状都能被正确清掉。
//!
//! ## 定案（老大 2026-12-07 09:56）
//!
//! - 保留期**默认 30 天**，设置里可改；
//! - **不查引用**：老会话里还在引用的图照删，前端显示图裂占位，这是接受的代价；
//! - 清理**默认开**；启动后延迟跑一次，不在启动路径上堵 IO；
//! - 只碰这四个根，`dist/` 之外任何东西（`index.db`、`MEMORY.md`、`projects/`、`personas/`）
//!   一律不碰 —— 有哨兵断言（`tests`）。
//!
//! ## 边界
//!
//! - 单个文件删不掉**只计数不中断**（被占用/只读都算）；
//! - 清理失败绝不阻断启动。

use std::path::{Path, PathBuf};

use serde_json::{json, Value as JsonValue};

/// 被清理的四个根（相对 `{dataRoot}`）。新增类别要显式加进来，别做通配扫描。
pub const MEDIA_ROOTS: [&str; 4] = ["images", "screenshots", "media", "clipboard-images"];

/// 默认保留期（天）。设置里没写就用这个。
pub const DEFAULT_KEEP_DAYS: i64 = 30;

/// 保留期上限，跟日志清理那档对齐（3650 天 ≈ 10 年，等于「别删」）。
pub const MAX_KEEP_DAYS: i64 = 3650;

/// 启动后多久跑第一次（毫秒）。3 分钟 —— 照 `SpillStore.Prune` 的形态，
/// 让窗口渲染、worker 握手这些先走完。
pub const STARTUP_DELAY_MS: u64 = 3 * 60 * 1000;

/// 设置里那份保留期（`settings/general.json` 的 Zustand persist
/// `wishfulclaw-settings.state.mediaRetentionDays`）。读不出来回默认值。
///
/// 与 `log/level.rs` 同一读法：**只读不回写**，文件坏了就当没设置过。
pub fn keep_days_from_settings(data_dir: &Path) -> i64 {
    let Ok(text) = std::fs::read_to_string(data_dir.join("settings").join("general.json")) else {
        return DEFAULT_KEEP_DAYS;
    };
    let Ok(root) = serde_json::from_str::<JsonValue>(&text) else {
        return DEFAULT_KEEP_DAYS;
    };
    root.get("wishfulclaw-settings")
        .and_then(|v| v.get("state"))
        .and_then(|v| v.get("mediaRetentionDays"))
        .and_then(JsonValue::as_i64)
        .map(clamp_keep_days)
        .unwrap_or(DEFAULT_KEEP_DAYS)
}

/// 保留期夹到 `[1, MAX_KEEP_DAYS]`。`0` / 负数按 1 处理 —— 「全删」不该是一个
/// 用户手滑能撞到的状态。
pub fn clamp_keep_days(days: i64) -> i64 {
    days.clamp(1, MAX_KEEP_DAYS)
}

/// 截止时间（毫秒）：`now - keepDays × 24h`。`mtime < cutoff` 的删。
pub fn cutoff_millis(now_ms: i64, keep_days: i64) -> i64 {
    now_ms - clamp_keep_days(keep_days) * 24 * 60 * 60 * 1000
}

#[derive(Default)]
pub struct CleanupReport {
    pub deleted: usize,
    pub freed_bytes: u64,
    pub failed: usize,
}

/// 跑一次清理。`keep_days` 已经在调用方夹过（这里再夹一次，兜住外部传参）。
pub fn cleanup(data_dir: &Path, keep_days: i64) -> JsonValue {
    let keep = clamp_keep_days(keep_days);
    let cutoff = cutoff_millis(now_millis(), keep);
    let mut report = CleanupReport::default();

    for root in MEDIA_ROOTS {
        let dir = data_dir.join(root);
        if dir.is_dir() {
            sweep(&dir, cutoff, &mut report);
        }
    }

    crate::log::log_info(
        "media-retention",
        &format!(
            "媒体清理：保留 {keep} 天，删除 {} 个文件（{} 字节），失败 {} 个",
            report.deleted, report.freed_bytes, report.failed
        ),
    );

    json!({
        "deletedCount": report.deleted,
        "freedBytes": report.freed_bytes,
        "failedCount": report.failed,
        "keepDays": keep,
    })
}

/// 递归扫一个根。只删**文件**，目录留着（按月目录清空后不碍事，下次还会再建）。
fn sweep(dir: &Path, cutoff: i64, report: &mut CleanupReport) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        // 目录读不了（权限/被占用）：跳过这一层，不影响其它根
        report.failed += 1;
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // `symlink_metadata` 而不是 `metadata`：符号链接指到别处，跟过去删就出界了
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            sweep(&path, cutoff, report);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let mtime = mtime_millis(&meta);
        if mtime >= cutoff {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                report.deleted += 1;
                report.freed_bytes += meta.len();
            }
            Err(_) => report.failed += 1,
        }
    }
}

fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        // 取不到时间就当作「很新」—— 宁可少删一个，也不误删
        .unwrap_or(i64::MAX)
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 启动路径上的一次性调度：延迟 [`STARTUP_DELAY_MS`] 后跑一次。
///
/// 单开一个线程，失败只在日志里留痕 —— **清理不该让应用起不来**。
pub fn spawn_startup_cleanup(data_dir: PathBuf) {
    std::thread::Builder::new()
        .name("media-retention".to_string())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(STARTUP_DELAY_MS));
            let keep = keep_days_from_settings(&data_dir);
            cleanup(&data_dir, keep);
        })
        .ok();
}

#[cfg(test)]
mod tests;
