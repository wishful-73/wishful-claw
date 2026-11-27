//! 文件监听 —— 壳主动推事件（T-239）。
//!
//! ## 事件名为什么要带 `:msgpack`
//!
//! 渲染端 `ipcClient.on` 对 `fs:dir-changed` 会先 `toMessagePackChannel` 再订阅，
//! 实际监听的名字是 `fs:dir-changed:msgpack`。**名字对不上，事件发出去也没人收** ——
//! 这类 bug 的表现是「监听注册成功但回调永不触发」，只能靠对着订阅端数名字排。
//!
//! ## payload 必须是 `{__mpBin}`
//!
//! `api-shim.js` 的 `revive` 见到这个键就还原成 `Uint8Array`，再交给
//! `decodeIpcMessagePack` 解对象。发裸 JSON 的话前端拿到的是普通对象，
//! `decodeIpcMessagePack` 会直接炸。
//!
//! ## 两张表分开存
//!
//! `dirs` 的 key 是「路径:recursive」（同一个目录可以同时以两种模式监听），
//! `files` 的 key 就是路径本身。混成一张表的话，`fs:unwatch-file` 会把同名的目录监听一起删掉。
//!
//! ## 失败策略不统一是照抄的
//!
//! 目录监听失败**静默忽略**（Electron `fs-handlers.ts:402`）；
//! 文件监听失败**抛错**（`misc-handlers.ts:196` 「treats a throw as no watch」）。
//! 看着不一致，但两边调用方对返回值的处理不同，统一了会有一边行为变化。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::json_to_mp;
use crate::log;

use super::args::{arg_bool, arg_path};

// ───────────────────────── 文件监听（主动推事件） ─────────────────────────

/// 监听表。key 是「路径:recursive」，与 Electron `fs-handlers.ts:380` 同构。
pub struct Watchers {
    inner: Mutex<WatchersInner>,
}

#[derive(Default)]
struct WatchersInner {
    dirs: HashMap<String, notify::RecommendedWatcher>,
    files: HashMap<String, notify::RecommendedWatcher>,
}

impl Watchers {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(WatchersInner::default()),
        }
    }
}

pub(super) fn watcher_key(path: &str, recursive: bool) -> String {
    format!("{path}:{recursive}")
}

/// 处理 `fs:watch-dir` / `fs:unwatch-dir` / `fs:watch-file` / `fs:unwatch-file`。
///
/// 推出去的事件名带 `:msgpack` 后缀（`fs:dir-changed:msgpack`），因为渲染端的
/// `ipcClient.on` 对 `fs:dir-changed` 会先 `toMessagePackChannel` 再订阅 ——
/// 名字对不上的话事件发出去也没人收。
pub fn handle_watch(
    app: &tauri::AppHandle,
    state: &crate::bridge::AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "fs:watch-dir" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:watch-dir 缺 path".to_string()));
            };
            let recursive = arg_bool(args, "recursive").unwrap_or(false);
            let key = watcher_key(&path, recursive);
            let mut guard = state.watchers.inner.lock().unwrap();
            if guard.dirs.contains_key(&key) {
                return Some(Ok(json!(null)));
            }
            let app_handle = app.clone();
            let watch_path = path.clone();
            let watch_path_for_event = path.clone();
            let watcher = make_watcher(
                Path::new(&path),
                recursive,
                move |changed| {
                    let payload = json!({
                        "path": watch_path_for_event,
                        "changedPath": changed,
                    });
                    emit_msgpack_event(&app_handle, "fs:dir-changed:msgpack", payload);
                },
            );
            match watcher {
                Ok(w) => {
                    guard.dirs.insert(key, w);
                    let _ = watch_path;
                    Some(Ok(json!(null)))
                }
                // Electron 侧 watch 失败是**静默忽略**（`fs-handlers.ts:402`），保持一致
                Err(err) => {
                    log::log_from("fs", &format!("监听目录 `{path}` 失败: {err}"));
                    Some(Ok(json!(null)))
                }
            }
        }
        "fs:unwatch-dir" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:unwatch-dir 缺 path".to_string()));
            };
            let recursive = arg_bool(args, "recursive").unwrap_or(false);
            let key = watcher_key(&path, recursive);
            if let Ok(mut guard) = state.watchers.inner.lock() {
                guard.dirs.remove(&key);
            }
            Some(Ok(json!(null)))
        }
        "fs:watch-file" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:watch-file 缺 path".to_string()));
            };
            let mut guard = state.watchers.inner.lock().unwrap();
            if guard.files.contains_key(&path) {
                return Some(Ok(json!({ "path": path })));
            }
            let app_handle = app.clone();
            let watch_path_for_event = path.clone();
            let watcher = make_watcher(
                Path::new(&path),
                false,
                move |_changed| {
                    emit_msgpack_event(
                        &app_handle,
                        "fs:file-changed:msgpack",
                        json!({ "path": watch_path_for_event }),
                    );
                },
            );
            match watcher {
                Ok(w) => {
                    guard.files.insert(path.clone(), w);
                    Some(Ok(json!({ "path": path })))
                }
                // 与 Electron 不同：那边抛错（`misc-handlers.ts:196`「treats a throw as no watch」）
                Err(err) => Some(Err(format!("Failed to watch file: {err}"))),
            }
        }
        "fs:unwatch-file" => {
            let Some(path) = arg_path(args) else {
                return Some(Err("fs:unwatch-file 缺 path".to_string()));
            };
            if let Ok(mut guard) = state.watchers.inner.lock() {
                guard.files.remove(&path);
            }
            Some(Ok(json!(null)))
        }
        _ => None,
    }
}

pub(super) fn make_watcher(
    path: &Path,
    recursive: bool,
    on_change: impl Fn(String) + Send + 'static,
) -> Result<notify::RecommendedWatcher, String> {
    use notify::{RecursiveMode, Watcher};
    let mut watcher =
        notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                // 只关心内容变更：Access 类事件会把「刚读一次文件」也报上来，噪音太大
                if matches!(event.kind, notify::EventKind::Modify(_) | notify::EventKind::Create(_) | notify::EventKind::Remove(_)) {
                    let changed = event
                        .paths
                        .first()
                        .map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default())
                        .unwrap_or_default();
                    on_change(changed);
                }
            }
        })
        .map_err(|e| e.to_string())?;
    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    watcher.watch(path, mode).map_err(|e| e.to_string())?;
    Ok(watcher)
}

/// emit 一个 MessagePack 事件。
///
/// 渲染端订阅的是 `toMessagePackChannel(name)`（带 `:msgpack`），收到的 payload
/// 必须是 `{__mpBin: <base64>}` —— `api-shim.js` 的 `revive` 见到这个键就还原成
/// `Uint8Array`，再由 `decodeIpcMessagePack` 解出对象。发裸 JSON 的话前端拿到的是
/// 一个普通对象，`decodeIpcMessagePack` 会直接炸。
pub(super) fn emit_msgpack_event(app: &tauri::AppHandle, event: &str, payload: JsonValue) {
    use tauri::Emitter;
    let mp = json_to_mp(&payload);
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, &mp) {
        log::log_from("fs", &format!("编码事件 `{event}` 失败: {e}"));
        return;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    if let Err(e) = app.emit(event, json!({ "__mpBin": encoded })) {
        log::log_from("fs", &format!("发送事件 `{event}` 失败: {e}"));
    }
}
