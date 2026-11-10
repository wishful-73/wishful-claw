//! 事件出口 + 查询：`update:check` 与它在渲染层的契约。

use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use super::state::{lock_arc, shared, DISTRIBUTION_INSTALLER};

pub(super) fn emit(app: &AppHandle, event: &str, payload: JsonValue) {
    if let Err(error) = app.emit(event, payload) {
        crate::worker::log_line(&format!("emit `{event}` 失败: {error}"));
    }
}

pub(super) fn emit_error(app: &AppHandle, message: &str) {
    emit(app, "update:error", json!({ "error": message }));
}

/// 从配置的 endpoint 反推 release 页面地址。
///
/// `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`
/// ⇒ `https://github.com/<owner>/<repo>/releases/latest`
///
/// 不从远端 `latest.json` 里读，是因为那份清单只保证有 `version` / `platforms`，
/// 不保证有页面地址。配置改仓库时这里自动跟着变，不用维护第二份常量。
pub(super) fn release_page_url(endpoint: &str) -> String {
    match endpoint.find("/releases/") {
        Some(index) => format!("{}/releases/latest", &endpoint[..index]),
        None => endpoint.to_string(),
    }
}

/// 读 `tauri.conf.json` 的 `plugins.updater.endpoints[0]`。
pub(super) fn configured_endpoint(app: &AppHandle) -> Option<String> {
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

pub(super) fn skipped_result(current_version: &str, release_url: &str) -> JsonValue {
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

pub(super) fn failure_result(error: impl Into<String>) -> JsonValue {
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
        Error::EmptyEndpoints => {
            "更新地址没配置：tauri.conf.json 的 plugins.updater.endpoints 是空的".to_string()
        }
        Error::ReleaseNotFound => {
            "更新服务器没有返回发布清单（latest.json），可能是还没发布过版本".to_string()
        }
        Error::TargetNotFound(target) => format!("发布清单里没有当前平台的条目：{target}"),
        Error::TargetsNotFound(targets) => {
            let list = targets.join("、");
            format!("发布清单是空的，没有任何平台条目（{list}）")
        }
        other => format!("检查更新失败：{other}"),
    }
}

pub(super) async fn check(app: &AppHandle, current_version: &str, release_url: &str) -> JsonValue {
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
