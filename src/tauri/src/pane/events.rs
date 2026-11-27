//! `pane:event` 的载荷拼装（T-239）。
//!
//! 裸 JSON 事件：polyfill 用原生 `listen` 收，**不走** MessagePack 名单。
//! 名字沿用 Electron `webview` 的语义（`did-start-loading` / `page-title-updated` …），
//! polyfill 才能原样转发给现有渲染层代码。

use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Emitter};

pub(super) fn emit_pane_event(app: &AppHandle, id: &str, name: &str, extra: JsonValue) {
    let mut payload = match extra {
        JsonValue::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    payload.insert("id".into(), json!(id));
    payload.insert("name".into(), json!(name));
    // 裸 JSON 事件：polyfill 用原生 `listen` 收，不经 MessagePack 名单。
    let _ = app.emit("pane:event", JsonValue::Object(payload));
}
