//! 找 worker 可执行文件 + 生成 pipe 端点名。
//!
//! 从 `worker.rs` 拆出（T-239）。这两个函数只回答「worker 在哪」和「管子叫什么」，
//! 与连接、读循环无关；混在 `Worker::start` 旁边会让启动流程读起来被搜索逻辑打断。

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

// ───────────────────────────── 环境探测 ─────────────────────────────

pub(super) fn resolve_worker_path() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("WISHFUL_CLAW_WORKER_PATH") {
        let pb = PathBuf::from(override_path.trim());
        if pb.exists() {
            return Some(pb);
        }
    }

    // T-252：产物名与旧实现区分。`concat!` 只吃字面量，`WORKER_EXE_NAME` 是 const，
    // 所以后缀在运行时拼。下面 `.join()` 一律用 `&exe_name`。
    let exe_name = if cfg!(windows) {
        format!("{}.exe", crate::brand::WORKER_EXE_NAME)
    } else {
        crate::brand::WORKER_EXE_NAME.to_string()
    };

    // 生产：exe 同级 / resources/worker
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join("worker").join(&exe_name), dir.join(&exe_name)] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }

    // 开发：<repo>/src/runtime/WishfulClaw.Worker/bin/<Config>/<tfm>/
    // CARGO_MANIFEST_DIR = <repo>/src/tauri，往上两级才是仓库根。
    //
    // T-031（2026-11-05）：原来只找 Debug。Debug 是 JIT 托管进程，截图那类
    // 670KB~7MB 的 base64 全部直接进 LOH，而 LOH 回收后不压缩 —— 实测
    // `frag=767.4MB`、5 分钟涨到 2GB 且不回落。Release 至少能少一层无优化分配，
    // 所以先找 Release，找不到再回退 Debug（保持原开发流程不受影响）。
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())?;
    for config in ["Release", "Debug"] {
        for tfm in ["net11.0", "net10.0", "net9.0", "net8.0"] {
            let candidate = repo_root
                .join("src")
                .join("runtime")
                .join("WishfulClaw.Worker")
                .join("bin")
                .join(config)
                .join(tfm)
                .join(&exe_name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn create_endpoint() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let suffix = format!("{:x}{:x}", nanos, std::process::id());
    if cfg!(windows) {
        format!(r"\\.\pipe\wishful-claw-{suffix}")
    } else {
        format!("/tmp/wishful-claw-{suffix}.sock")
    }
}
