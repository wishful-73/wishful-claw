//! 更新链路的壳侧状态：`UpdaterState` / `Inner` 状态机、进度记账、快照。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Manager};

use super::manifest::ReleaseManifest;

/// 进度事件的最小间隔。低于这个频率对肉眼没有增益，只是把 IPC 和重渲染堆起来。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// 本仓只有 NSIS 一种发行形态（`bundle.targets = ["nsis"]`）。
pub(super) const DISTRIBUTION_INSTALLER: &str = "installer";

/// 更新链路的壳侧状态。
///
/// 内部 `Arc<Mutex<Inner>>`：异步任务（下载）要在 `'static` 闭包里持有它，
/// 而从 `AppHandle` 取出来的 `State<'_>` 带生命周期，穿不过 `await`。
pub struct UpdaterState {
    pub(super) inner: Arc<Mutex<Inner>>,
}

impl UpdaterState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
        }
    }
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self::new()
    }
}

pub(super) struct Inner {
    pub(super) phase: &'static str,
    pub(super) available_version: Option<String>,
    pub(super) downloaded_version: Option<String>,
    pub(super) release_notes: String,
    pub(super) release_url: String,
    pub(super) operation_id: u64,
    /// 点「安装」时预期的版本号 —— 用于装完重启后核对是不是真的换上了。
    pub(super) expected_version: Option<String>,
    pub(super) error: Option<String>,
    pub(super) percent: Option<f64>,
    pub(super) transferred: Option<u64>,
    pub(super) total: Option<u64>,
    pub(super) bytes_per_second: Option<f64>,
    pub(super) elapsed_ms: Option<u64>,
    pub(super) declared_installer_size: Option<u64>,
    /// 查到的远端清单。`download` 需要它来拼地址、取 sha512。
    pub(super) pending_release: Option<ReleaseManifest>,
    /// 下载完成但还没安装的安装包**路径**。
    ///
    /// 存路径而不是字节：安装包 70~130 MB，整份留在内存里只为交给 `Command` 启动
    /// 一个进程，白占一趟；而 `install` 要的是一个能执行的 .exe 路径。
    pub(super) installer_path: Option<PathBuf>,
    pub(super) downloading: bool,
    pub(super) started_at: Option<Instant>,
    pub(super) last_emit: Option<Instant>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            phase: "idle",
            available_version: None,
            downloaded_version: None,
            release_notes: String::new(),
            release_url: String::new(),
            operation_id: 0,
            expected_version: None,
            error: None,
            percent: None,
            transferred: None,
            total: None,
            bytes_per_second: None,
            elapsed_ms: None,
            declared_installer_size: None,
            pending_release: None,
            installer_path: None,
            downloading: false,
            started_at: None,
            last_emit: None,
        }
    }
}

impl Inner {
    /// 是否处在由壳侧任务推进的阶段（下载 / 安装）。
    ///
    /// 这两段不能被一次普通的重查拉回 `available`：后台下载中用户重新打开更新弹窗，
    /// 或巡检恰好跑了一轮，都会让界面退回「开始下载」，看起来像进度被重置。
    pub(super) fn is_busy(&self) -> bool {
        self.downloading || self.phase == "downloading" || self.phase == "installing"
    }

    /// 把一次「发现新版本」写入状态。返回 `false` 表示当前正在下载/安装，
    /// 或已经下载好了同一版本 —— 调用方不得广播 `update:available` 去覆盖界面。
    pub(super) fn apply_available(
        &mut self,
        release: ReleaseManifest,
        notes: String,
        page: String,
    ) -> bool {
        let new_version = release.version.clone();
        if self.is_busy()
            || (self.phase == "downloaded"
                && self.downloaded_version.as_deref() == Some(new_version.as_str()))
        {
            return false;
        }
        self.phase = "available";
        self.available_version = Some(new_version.clone());
        self.release_notes = notes;
        self.release_url = page;
        self.error = None;
        // 上一轮下好的包如果版本不同，留着会让「已下载」指向一个过期的包。
        if self.downloaded_version.as_deref() != Some(new_version.as_str()) {
            self.installer_path = None;
            self.downloaded_version = None;
        }
        self.pending_release = Some(release);
        true
    }

    /// 下载开始时重置进度，但保留 `available_version` —— 界面上「发现 1.0.7」不该在点下载后消失。
    pub(super) fn begin_download(&mut self) -> u64 {
        self.phase = "downloading";
        self.error = None;
        self.operation_id += 1;
        self.percent = None;
        self.transferred = Some(0);
        self.total = None;
        self.bytes_per_second = None;
        self.elapsed_ms = Some(0);
        self.declared_installer_size = None;
        self.installer_path = None;
        self.downloaded_version = None;
        self.downloading = true;
        self.started_at = Some(Instant::now());
        self.last_emit = None;
        self.operation_id
    }

    /// 记账一个 chunk。返回 `Some(payload)` 表示「这一刻该发事件」。
    pub(super) fn on_chunk(&mut self, len: usize, content_length: Option<u64>) -> Option<JsonValue> {
        self.transferred = Some(self.transferred.unwrap_or(0) + len as u64);
        if let Some(total) = content_length {
            self.total = Some(total);
            self.declared_installer_size = Some(total);
        }

        let started = match self.started_at {
            Some(at) => at,
            None => {
                let at = Instant::now();
                self.started_at = Some(at);
                at
            }
        };
        let elapsed = started.elapsed();
        self.elapsed_ms = Some(elapsed.as_millis() as u64);

        let transferred = self.transferred.unwrap_or(0);
        let secs = elapsed.as_secs_f64();
        if secs > 0.05 {
            self.bytes_per_second = Some(transferred as f64 / secs);
        }

        // `percent` 单调不倒退：`total` 从 Content-Length 来，换 chunk 时不会变，
        // 但一旦出现倒退，进度条会往回跳，比卡住更像坏了。
        let next = match self.total {
            Some(total) if total > 0 => {
                let raw = (transferred as f64 * 100.0 / total as f64).min(100.0);
                Some(self.percent.map_or(raw, |prev| raw.max(prev)))
            }
            _ => self.percent,
        };
        self.percent = next;

        let due = match self.last_emit {
            Some(at) => at.elapsed() >= PROGRESS_INTERVAL,
            None => true,
        };
        if !due {
            return None;
        }
        self.last_emit = Some(Instant::now());
        Some(self.progress_json())
    }

    pub(super) fn progress_json(&self) -> JsonValue {
        json!({
            "percent": self.percent,
            "transferred": self.transferred,
            "total": self.total,
            "bytesPerSecond": self.bytes_per_second,
            "elapsedMs": self.elapsed_ms,
            "declaredInstallerSize": self.declared_installer_size,
        })
    }

    /// `update:status` 的完整快照。键集不许删 —— 见模块头「快照形状是渲染层的硬约束」。
    pub(super) fn snapshot_json(&self, current_version: &str) -> JsonValue {
        let mut out = json!({
            "success": true,
            "phase": self.phase,
            "currentVersion": current_version,
            "availableVersion": self.available_version,
            "downloadedVersion": self.downloaded_version,
            "releaseNotes": self.release_notes,
            "operationId": self.operation_id,
            "expectedVersion": self.expected_version,
            "percent": self.percent,
            "transferred": self.transferred,
            "total": self.total,
            "bytesPerSecond": self.bytes_per_second,
            "elapsedMs": self.elapsed_ms,
            "declaredInstallerSize": self.declared_installer_size,
            "distribution": DISTRIBUTION_INSTALLER,
            "supportsAutoInstall": true,
            "releaseUrl": self.release_url,
        });
        // `json!` 里写重复键会静默覆盖（T-016 踩过），所以 `error` 单独插在最后。
        out["error"] = json!(self.error);
        out
    }
}

/// 取状态里的 `Arc`。立刻脱离 `State<'_>` 的生命周期，后面可以跨 `await` 持有。
pub(super) fn shared(app: &AppHandle) -> Arc<Mutex<Inner>> {
    app.state::<UpdaterState>().inner.clone()
}

/// 从 `Arc` 上取守卫。
///
/// 不能写成 `lock(app) -> MutexGuard<'static, _>`：`app.state::<T>()` 返回的 `State<'_, T>`
/// 生命周期绑在 `&app` 上，守卫借的是它背后的 `Mutex`，所以只能在调用点先把 `Arc` 拿成
/// 局部变量，再在这里借。poison 一律 `into_inner()` —— 更新链路里一次 panic 不该让
/// 整个面板永久锁死。
pub(super) fn lock_arc<'a>(inner: &'a Arc<Mutex<Inner>>) -> std::sync::MutexGuard<'a, Inner> {
    match inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}
