//! 采样循环与节流（T-239）。
//!
//! ## 面板不开就不采
//!
//! 自 2026-11-04 起渲染层对 `diagnostics:memory` 零调用，5 秒一次的采样本该纯属白烧 ——
//! 实测每次 `capture` 约 39 ms，12 次/分钟就是 **0.78% 单核常驻**。
//! 现在改成：面板读过（`PANEL_WARM_MILLIS` 内）才按 5 秒节奏跑，否则只在落盘时刻才采一次。
//!
//! ## 首次落盘必须马上发生
//!
//! `last_log: Option<Instant>` 初值 `None` = 「一次都没落过盘」= 已到期，第一轮就落盘
//! （启动画像必须有据可查）。
//!
//! **别写成 `Instant::now() - LOG_INTERVAL`** —— `Instant` 在 Windows 上以**系统启动时刻**为基准，
//! 开机不足 `LOG_INTERVAL`（5 分钟）时那次减法直接下溢 panic；release 是 `panic = "abort"`，
//! 整个壳在启动第 8 秒闪退（2026-11-20 真机复现三次，T-450）。
//!
//! **也别改成 `Instant::now()`** —— 那会把首次落盘推到 5 分钟后，整个启动阶段一行 memory 日志都没有。

use std::path::PathBuf;

use serde_json::Value as JsonValue;

use crate::worker::Worker;

use super::capture::{capture, Snapshot};
use super::report::{emit_log, now_ms};
use super::{FIRST_SAMPLE_DELAY, LOG_INTERVAL, SAMPLE_INTERVAL};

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
    pub(super) fn panel_idle_ms(&self) -> u64 {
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
pub(super) const PANEL_WARM_MILLIS: u64 = 60_000;

/// 这一轮要不要真的去采。
///
/// - 落盘到点 → 必须采（趋势数据不能断）
/// - 面板最近读过 → 采（要给面板近实时数）
/// - 否则 → **跳过**，省掉一次全树枚举
///
/// 抽成纯函数是为了能测：`capture` 依赖真实进程树，没法在单测里断言。
pub(super) fn should_sample(panel_idle_ms: u64, since_log_ms: u64) -> bool {
    since_log_ms >= LOG_INTERVAL.as_millis() as u64 || panel_idle_ms < PANEL_WARM_MILLIS
}

/// 距上次落盘多少毫秒。`None` = 一次都没落过盘 → `u64::MAX`（等同「已到期」）。
///
/// 抽成纯函数是为了能测。这里**没有** `Instant - Duration`，所以不存在下溢
/// （见文件头「首次落盘必须马上发生」）。
pub(super) fn since_last_log_ms(last_log: Option<std::time::Instant>) -> u64 {
    last_log
        .map(|at| at.elapsed().as_millis() as u64)
        .unwrap_or(u64::MAX)
}

/// 启动采样循环。面板活跃时 5 秒采一次，5 分钟必落一次盘（趋势用）。
pub fn start_monitor(latest: std::sync::Arc<Latest>, worker: std::sync::Arc<Worker>, data_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // 先等页面加载完再采第一轮，理由见 FIRST_SAMPLE_DELAY。
        tokio::time::sleep(FIRST_SAMPLE_DELAY).await;

        let mut ticker = tokio::time::interval(SAMPLE_INTERVAL);
        // `None` = 一次都没落过盘，等同「已到期」：第一轮就落盘，启动画像必须有据可查。
        // 别写成 `Instant::now() - LOG_INTERVAL`（开机不足 5 分钟会下溢 panic，T-450），
        // 也别写成 `Instant::now()`（首次落盘会被推到 5 分钟后）。
        let mut last_log: Option<std::time::Instant> = None;

        loop {
            ticker.tick().await;

            let since_log_ms = since_last_log_ms(last_log);
            // 无人看的时候不做无谓的全树枚举（见 Latest 的注释）
            if !should_sample(latest.panel_idle_ms(), since_log_ms) {
                continue;
            }

            let snapshot = capture(&worker).await;

            // 到点才落盘（5 分钟），但采样是 5 秒 —— 面板读缓存，能看到近实时数据
            if since_log_ms >= LOG_INTERVAL.as_millis() as u64 {
                emit_log(&snapshot, &data_dir);
                last_log = Some(std::time::Instant::now());
            }

            latest.store(snapshot);
        }
    });
}
