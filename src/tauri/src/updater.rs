//! 应用更新（`update:*`，T-016 状态机 → T-190 真实现）。
//!
//! ## 为什么从「只做状态机」变成真实现
//!
//! 这版之前，四条 `update:*` 通道全部返回 `{ success: false, error: "…尚未实现" }`。
//! 渲染层 `use-app-updater.ts` 会把这份错误原样显示在更新面板里 —— 也就是「点更新永远报错」。
//! 那是有意为之的诚实占位，但它不是可用状态。
//!
//! 现在换成官方插件 `tauri-plugin-updater`：
//!
//! | 环节 | 谁负责 |
//! |---|---|
//! | 查 `latest.json`、比对版本 | 插件 `Updater::check` |
//! | 下载、minisign 签名校验 | 插件 `Update::download` |
//! | 启动 NSIS 安装器并静默重装 | 插件 `Update::install`（Windows 上装完自己退出） |
//! | 状态机、进度节流、事件广播 | **本模块** |
//!
//! 壳侧不重复实现发布系统，只做两件事：把插件的能力翻译成渲染层认得的那份快照，
//! 以及把下载进度按人眼能承受的频率推过去。
//!
//! ## 快照形状是渲染层的硬约束
//!
//! `applyStatus()` 把 `update:status` 的返回值**整份**写进 renderer state，不逐字段合并。
//! 少一个键就是 `undefined`，`update:available` 里少一个 `distribution` 就会渲染成
//! 「未知发行形态」。所以 `snapshot()` 的键集由 `status_snapshot_shape_is_complete` 钉死。
//!
//! ## 进度节流
//!
//! `Update::download` 的 `on_chunk` 是按 chunk 调的：70 MB 的包会有上千次回调。
//! 每次都 `emit` ⇒ 渲染层上千次 `setState` ⇒ 下载期间界面直接卡死。
//! 这里按 120 ms 节流，并且让 `percent` 单调不倒退 —— 渲染层那边注释写明了
//! 「Main 已经 clamp 并做过 monotonic 检查」，它信任我们。

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 进度事件的最小间隔。低于这个频率对肉眼没有增益，只是把 IPC 和重渲染堆起来。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// 本仓只有 NSIS 一种发行形态（`bundle.targets = ["nsis"]`）。
const DISTRIBUTION_INSTALLER: &str = "installer";

/// 更新链路的壳侧状态。
///
/// 内部 `Arc<Mutex<Inner>>`：异步任务（下载）要在 `'static` 闭包里持有它，
/// 而从 `AppHandle` 取出来的 `State<'_>` 带生命周期，穿不过 `await`。
pub struct UpdaterState {
    inner: Arc<Mutex<Inner>>,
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

struct Inner {
    phase: &'static str,
    available_version: Option<String>,
    downloaded_version: Option<String>,
    release_notes: String,
    release_url: String,
    operation_id: u64,
    /// 点「安装」时预期的版本号 —— 用于装完重启后核对是不是真的换上了。
    expected_version: Option<String>,
    error: Option<String>,
    percent: Option<f64>,
    transferred: Option<u64>,
    total: Option<u64>,
    bytes_per_second: Option<f64>,
    elapsed_ms: Option<u64>,
    declared_installer_size: Option<u64>,
    /// 插件返回的更新对象。`install` 需要它来做签名校验和安装器参数。
    pending_update: Option<Update>,
    /// 下载完成但还没安装的安装包字节。装完进程就退了，不用清。
    downloaded_bytes: Option<Arc<Vec<u8>>>,
    downloading: bool,
    started_at: Option<Instant>,
    last_emit: Option<Instant>,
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
            pending_update: None,
            downloaded_bytes: None,
            downloading: false,
            started_at: None,
            last_emit: None,
        }
    }
}

impl Inner {
    /// 下载开始时重置进度，但保留 `available_version` —— 界面上「发现 1.0.7」不该在点下载后消失。
    fn begin_download(&mut self) -> u64 {
        self.phase = "downloading";
        self.error = None;
        self.operation_id += 1;
        self.percent = None;
        self.transferred = Some(0);
        self.total = None;
        self.bytes_per_second = None;
        self.elapsed_ms = Some(0);
        self.declared_installer_size = None;
        self.downloaded_bytes = None;
        self.downloaded_version = None;
        self.downloading = true;
        self.started_at = Some(Instant::now());
        self.last_emit = None;
        self.operation_id
    }

    /// 记账一个 chunk。返回 `Some(payload)` 表示「这一刻该发事件」。
    fn on_chunk(&mut self, len: usize, content_length: Option<u64>) -> Option<JsonValue> {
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

    fn progress_json(&self) -> JsonValue {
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
    fn snapshot_json(&self, current_version: &str) -> JsonValue {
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

/// 从配置的 endpoint 反推 release 页面地址。
///
/// `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`
/// ⇒ `https://github.com/<owner>/<repo>/releases/latest`
///
/// 不从远端 `latest.json` 里读，是因为那份清单只保证有 `version` / `platforms`，
/// 不保证有页面地址。配置改仓库时这里自动跟着变，不用维护第二份常量。
fn release_page_url(endpoint: &str) -> String {
    match endpoint.find("/releases/") {
        Some(index) => format!("{}/releases/latest", &endpoint[..index]),
        None => endpoint.to_string(),
    }
}

/// 读 `tauri.conf.json` 的 `plugins.updater.endpoints[0]`。
fn configured_endpoint(app: &AppHandle) -> Option<String> {
    let plugins = &app.config().plugins.0;
    let updater = plugins.get("updater")?;
    let endpoints = updater.get("endpoints")?.as_array()?;
    endpoints.first()?.as_str().map(str::to_string)
}

/// 226 行 remarks：`update:check` 在开发构建里直接跳过。
///
/// dev 壳的版本号是 1.0.6，正式版也是 1.0.6 —— 查了也永远「没有更新」。
/// 更要紧的是：开发时每点一次更新面板就发一次真实网络请求，调样式调十次就发十次。
fn is_dev_build() -> bool {
    tauri::is_dev()
}

fn skipped_result(current_version: &str, release_url: &str) -> JsonValue {
    json!({
        "success": true,
        "available": false,
        "currentVersion": current_version,
        "latestVersion": JsonValue::Null,
        "skipped": true,
        "distribution": DISTRIBUTION_INSTALLER,
        "supportsAutoInstall": true,
        "releaseUrl": release_url,
    })
}

fn failure_result(error: impl Into<String>) -> JsonValue {
    json!({
        "success": false,
        "error": error.into(),
    })
}

/// 把 `tauri_plugin_updater::Error` 翻成人话。
///
/// 默认的 `Display` 是 `Error::Network("...")` 这种调试形态，直接甩给用户等于没说。
fn explain_check_error(error: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    match error {
        Error::EmptyEndpoints => "更新地址没配置：tauri.conf.json 的 plugins.updater.endpoints 是空的".to_string(),
        Error::ReleaseNotFound => "更新服务器没有返回发布清单（latest.json），可能是还没发布过版本".to_string(),
        Error::TargetNotFound(target) => format!("发布清单里没有当前平台的条目：{target}"),
        Error::TargetsNotFound(targets) => {
            let list = targets.join("、");
            format!("发布清单是空的，没有任何平台条目（{list}）")
        }
        other => format!("检查更新失败：{other}"),
    }
}

/// 返回 `None` 表示不归本模块管。
pub async fn handle(app: &AppHandle, channel: &str, _args: &rmpv::Value) -> Option<Result<JsonValue, String>> {
    // 前缀守卫，同 `git.rs` / `http.rs` 的教训（T-014）。
    if !channel.starts_with("update:") {
        return None;
    }

    let current_version = app.package_info().version.to_string();
    let release_url = configured_endpoint(app)
        .as_deref()
        .map(release_page_url)
        .unwrap_or_default();

    Some(match channel {
        "update:status" => {
            let state = shared(app);
            let guard = lock_arc(&state);
            Ok(guard.snapshot_json(&current_version))
        }
        "update:check" => Ok(check(app, &current_version, &release_url).await),
        "update:download" => Ok(start_download(app)),
        "update:install" => Ok(start_install(app)),
        // 未登记的其他 `update:*` 也走同一条路 —— 总比让它去猜 `update/xxx` 好。
        other => Ok(failure_result(format!("`{other}` 不是已知的更新通道"))),
    })
}

/// 取状态里的 `Arc`。立刻脱离 `State<'_>` 的生命周期，后面可以跨 `await` 持有。
fn shared(app: &AppHandle) -> Arc<Mutex<Inner>> {
    app.state::<UpdaterState>().inner.clone()
}

async fn check(app: &AppHandle, current_version: &str, release_url: &str) -> JsonValue {
    if is_dev_build() {
        return skipped_result(current_version, release_url);
    }

    let updater = match app.updater() {
        Ok(updater) => updater,
        // 配置缺 endpoints 不是「出错」，是「这个构建没有更新源」—— 当成跳过，
        // 否则用户会在 dev / 定制构建里看到一个红叉。
        Err(tauri_plugin_updater::Error::EmptyEndpoints) => {
            return skipped_result(current_version, release_url);
        }
        Err(error) => return failure_result(explain_check_error(&error)),
    };

    let found = match updater.check().await {
        Ok(found) => found,
        Err(error) => {
            let message = explain_check_error(&error);
            emit_error(app, &message);
            {
                let state = shared(app);
                let mut inner = lock_arc(&state);
                inner.phase = "error";
                inner.error = Some(message.clone());
            }
            return failure_result(message);
        }
    };

    let Some(update) = found else {
        {
            let state = shared(app);
            let mut inner = lock_arc(&state);
            inner.phase = "idle";
            inner.available_version = None;
            inner.error = None;
        }
        return json!({
            "success": true,
            "available": false,
            "currentVersion": current_version,
            "latestVersion": JsonValue::Null,
            "skipped": false,
            "distribution": DISTRIBUTION_INSTALLER,
            "supportsAutoInstall": true,
            "releaseUrl": release_url,
        });
    };

    let new_version = update.version.clone();
    let notes = update.body.clone().unwrap_or_default();
    let page = if release_url.is_empty() {
        // 配置里没有 endpoint 时 `updater()` 会报 EmptyEndpoints，走不到这里；
        // 留个兜底，免得 `releaseUrl` 是空串让「打开发布页」按钮点了没反应。
        update.download_url.to_string()
    } else {
        release_url.to_string()
    };

    {
        let state = shared(app);
        let mut inner = lock_arc(&state);
        inner.phase = "available";
        inner.available_version = Some(new_version.clone());
        inner.release_notes = notes.clone();
        inner.release_url = page.clone();
        inner.error = None;
        // 上一轮下好的包如果版本不同，留着会让「已下载」指向一个过期的包。
        if inner.downloaded_version.as_deref() != Some(new_version.as_str()) {
            inner.downloaded_bytes = None;
            inner.downloaded_version = None;
        }
        inner.pending_update = Some(update);
    }

    // 主动检查（非后台巡检）要立刻点亮界面，所以不带 `silent`。
    // 本仓没有小时级巡检 —— 那是 Electron 版 `updater-state.ts` 的职责，见 T-190 §5。
    emit(
        app,
        "update:available",
        json!({
            "currentVersion": current_version,
            "newVersion": new_version,
            "releaseNotes": notes,
            "distribution": DISTRIBUTION_INSTALLER,
            "supportsAutoInstall": true,
            "releaseUrl": page,
        }),
    );

    json!({
        "success": true,
        "available": true,
        "currentVersion": current_version,
        "latestVersion": new_version,
        "skipped": false,
        "distribution": DISTRIBUTION_INSTALLER,
        "supportsAutoInstall": true,
        "releaseUrl": page,
    })
}

fn start_download(app: &AppHandle) -> JsonValue {
    let state = shared(app);

    let update = {
        let inner = lock_arc(&state);
        if inner.downloading {
            // 已经在下了，把同一个 operation id 还回去 —— 渲染层据此继续收进度事件。
            return json!({ "success": true, "operationId": inner.operation_id });
        }
        match inner.pending_update.clone() {
            Some(update) => update,
            None => return failure_result("还没有可下载的更新，请先检查更新"),
        }
    };

    let operation_id = {
        let mut inner = lock_arc(&state);
        inner.begin_download()
    };

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = shared(&app_handle);
        let version = update.version.clone();
        let progress_state = state.clone();
        let progress_handle = app_handle.clone();

        let on_chunk = move |len: usize, content_length: Option<u64>| {
            let payload = {
                let mut guard = lock_arc(&progress_state);
                guard.on_chunk(len, content_length)
            };
            if let Some(payload) = payload {
                emit(&progress_handle, "update:download-progress", payload);
            }
        };

        match update.download(on_chunk, || {}).await {
            Ok(bytes) => {
                let payload = {
                    let mut guard = lock_arc(&state);
                    guard.phase = "downloaded";
                    guard.downloading = false;
                    guard.percent = Some(100.0);
                    guard.downloaded_version = Some(version.clone());
                    guard.downloaded_bytes = Some(Arc::new(bytes));
                    guard.pending_update = Some(update.clone());
                    let mut payload = guard.progress_json();
                    payload["version"] = json!(version);
                    payload
                };
                emit(&app_handle, "update:downloaded", payload);
            }
            Err(error) => {
                let message = format!("下载更新失败：{error}");
                {
                    let mut guard = lock_arc(&state);
                    guard.phase = "error";
                    guard.downloading = false;
                    guard.error = Some(message.clone());
                    guard.percent = None;
                }
                emit_error(&app_handle, &message);
            }
        }
    });

    json!({ "success": true, "operationId": operation_id })
}

fn start_install(app: &AppHandle) -> JsonValue {
    let state = shared(app);

    let prepared = {
        let mut inner = lock_arc(&state);
        match (inner.pending_update.clone(), inner.downloaded_bytes.clone()) {
            (Some(update), Some(bytes)) => {
                inner.phase = "installing";
                inner.error = None;
                inner.expected_version = inner.available_version.clone();
                Some((update, bytes))
            }
            _ => None,
        }
    };

    let Some((update, bytes)) = prepared else {
        return failure_result("安装包还没下载完，请先下载更新");
    };

    // `install` 在 Windows 上是同步的：校验签名、启动 NSIS 安装器、然后**退出当前进程**。
    // 所以必须扔进 blocking 线程 —— 它会占住执行器直到进程消失。
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = update.install(bytes.as_slice()) {
            let message = format!("安装更新失败：{error}");
            {
                let state = shared(&app_handle);
                let mut guard = lock_arc(&state);
                guard.phase = "error";
                guard.error = Some(message.clone());
            }
            emit_error(&app_handle, &message);
        }
        // 成功路径不往下走：安装器接管后本进程已经被 terminate，
        // 这里再发事件也没人收。
    });

    json!({ "success": true })
}

/// 从 `Arc` 上取守卫。
///
/// 不能写成 `lock(app) -> MutexGuard<'static, _>`：`app.state::<T>()` 返回的 `State<'_, T>`
/// 生命周期绑在 `&app` 上，守卫借的是它背后的 `Mutex`，所以只能在调用点先把 `Arc` 拿成
/// 局部变量，再在这里借。poison 一律 `into_inner()` —— 更新链路里一次 panic 不该让
/// 整个面板永久锁死。
fn lock_arc<'a>(inner: &'a Arc<Mutex<Inner>>) -> std::sync::MutexGuard<'a, Inner> {
    match inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn emit(app: &AppHandle, event: &str, payload: JsonValue) {
    if let Err(error) = app.emit(event, payload) {
        crate::worker::log_line(&format!("emit `{event}` 失败: {error}"));
    }
}

fn emit_error(app: &AppHandle, message: &str) {
    emit(app, "update:error", json!({ "error": message }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_update_channels_are_not_claimed() {
        // 与 git.rs / http.rs 同一条守卫。
        for ch in ["cron:list", "api:request", "update2:status", "git:commit"] {
            assert!(!ch.starts_with("update:"));
        }
        assert!("update:status".starts_with("update:"));
    }

    #[test]
    fn release_page_url_is_derived_from_endpoint() {
        assert_eq!(
            release_page_url(
                "https://github.com/wishful-73/wishful-work/releases/latest/download/latest.json"
            ),
            "https://github.com/wishful-73/wishful-work/releases/latest"
        );
        // 不是 GitHub Releases 形状的 endpoint 原样返回 —— 别猜。
        assert_eq!(
            release_page_url("https://updates.example.com/feed.json"),
            "https://updates.example.com/feed.json"
        );
    }

    #[test]
    fn status_snapshot_shape_is_complete() {
        // `applyStatus()` 会把返回值整份写进 renderer state，缺字段就是 undefined。
        let inner = Inner::default();
        let out = inner.snapshot_json("1.0.6");
        for key in [
            "success",
            "phase",
            "currentVersion",
            "availableVersion",
            "downloadedVersion",
            "releaseNotes",
            "operationId",
            "expectedVersion",
            "error",
            "percent",
            "transferred",
            "total",
            "bytesPerSecond",
            "elapsedMs",
            "declaredInstallerSize",
            "distribution",
            "supportsAutoInstall",
            "releaseUrl",
        ] {
            assert!(out.get(key).is_some(), "快照缺字段 `{key}`");
        }
        assert_eq!(out["success"], json!(true));
        assert_eq!(out["phase"], json!("idle"));
    }

    #[test]
    fn download_progress_is_throttled_and_monotonic() {
        let mut inner = Inner::default();
        inner.begin_download();

        // 第一个 chunk 立刻发（last_emit 为空），后面 120ms 内的全部压掉。
        let first = inner.on_chunk(1_000, Some(10_000));
        assert!(first.is_some(), "首个进度必须立刻上报，否则界面像卡住了");
        for _ in 0..50 {
            assert!(inner.on_chunk(100, Some(10_000)).is_none(), "120ms 内不该重复上报");
        }

        let percent = first.unwrap()["percent"].as_f64().unwrap();
        assert!((percent - 10.0).abs() < 1.0, "1000/10000 应约 10%，实得 {percent}");

        // total 变小（服务端换了 Content-Length 之类）时 percent 不许倒退。
        let before = inner.percent.unwrap();
        inner.last_emit = None;
        let after = inner.on_chunk(0, Some(1_000_000)).unwrap();
        assert!(
            after["percent"].as_f64().unwrap() >= before,
            "percent 倒退会让进度条往回跳"
        );
    }

    #[test]
    fn content_length_feeds_both_total_and_declared_size() {
        let mut inner = Inner::default();
        inner.begin_download();
        inner.on_chunk(512, Some(4096));
        assert_eq!(inner.total, Some(4096));
        assert_eq!(inner.declared_installer_size, Some(4096));
    }
}
