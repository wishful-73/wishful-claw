//! 下载与安装两段生命周期。两者都必须脱离调用栈：下载是异步任务，
//! 安装是 blocking 任务（Windows 上装完会 terminate 当前进程）。

use std::sync::Arc;

use serde_json::{json, Value as JsonValue};
use tauri::AppHandle;
use tauri_plugin_updater::Update;

use super::check::{emit, emit_error, failure_result};
use super::state::{lock_arc, shared};

pub(super) fn start_download(app: &AppHandle) -> JsonValue {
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

pub(super) fn start_install(app: &AppHandle) -> JsonValue {
    let state = shared(app);

    let prepared: Option<(Update, Arc<Vec<u8>>)> = {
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
