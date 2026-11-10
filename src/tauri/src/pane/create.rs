//! 建子 WebView（T-239）。
//!
//! ## 同 id 重复创建 = 复用，不是报错
//!
//! 渲染层 React 严格模式下 effect 会跑两遍。报错或者建两个都会让组件挂上一个
//! 不是自己的句柄。
//!
//! ## 导航策略与主窗口是两套语义
//!
//! 面板里的一切导航都放行 —— 这是用户自己的浏览器。主窗口的 `nav::decide`
//! 挡外链，那是另一个场景，别合并。

use rmpv::Value as MpValue;
use serde_json::json;
use serde_json::Value as JsonValue;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager};

use crate::bridge::AppState;

use super::args::{bounds_of, id_of, str_arg};
use super::events::emit_pane_event;

pub(super) fn create(app: &AppHandle, state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let id = id_of(args)?;
    let url = str_arg(args, "url").ok_or("pane:create 缺 url")?;
    let (x, y, width, height) = bounds_of(args)?;

    // 同 id 重复创建 = 复用。渲染层 React 严格模式下 effect 会跑两遍，
    // 报错或者建两个都会让组件挂上一个不是自己的句柄。
    if let Some(existing) = state.panes.get(&id) {
        existing
            .set_position(LogicalPosition::new(x, y))
            .map_err(|e| format!("pane set_position: {e}"))?;
        existing
            .set_size(LogicalSize::new(width, height))
            .map_err(|e| format!("pane set_size: {e}"))?;
        return Ok(json!({ "id": id, "created": false }));
    }

    let parsed: tauri::Url = url
        .parse()
        .map_err(|e| format!("pane:create url 非法 {url}: {e}"))?;
    let window = app
        .get_window("main")
        .ok_or("pane:create 找不到主窗口（窗口还没建好？）")?;

    // 事件闭包要 `'static`，自己持一份 id。
    let id_for_nav = id.clone();
    let app_for_nav = app.clone();
    let id_for_load = id.clone();
    let app_for_load = app.clone();
    let id_for_title = id.clone();
    let app_for_title = app.clone();
    let id_for_window = id.clone();
    let app_for_window = app.clone();

    let label = format!("pane-{id}");
    let builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
        // 面板里的一切导航都放行：这是用户自己的浏览器。
        // 与主窗口的 `nav::decide`（挡外链）是两套语义，别合并。
        .on_navigation(move |nav_url| {
            emit_pane_event(
                &app_for_nav,
                &id_for_nav,
                "will-navigate",
                json!({ "url": nav_url.to_string() }),
            );
            true
        })
        // `window.open` / target=_blank：直接放行在当前面板里（Electron 侧
        // `setWindowOpenHandler` 在内置浏览器里也是这个语义），不在这里弹新窗。
        .on_new_window(move |new_url, _features| {
            emit_pane_event(
                &app_for_window,
                &id_for_window,
                "new-window",
                json!({ "url": new_url.to_string() }),
            );
            tauri::webview::NewWindowResponse::Allow
        })
        .on_page_load(move |_webview, payload| {
            let name = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "did-start-loading",
                tauri::webview::PageLoadEvent::Finished => "did-finish-load",
            };
            emit_pane_event(
                &app_for_load,
                &id_for_load,
                name,
                json!({ "url": payload.url().to_string() }),
            );
        })
        .on_document_title_changed(move |_webview, title| {
            emit_pane_event(&app_for_title, &id_for_title, "page-title-updated", json!({ "title": title }));
        });

    let webview = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width, height))
        .map_err(|e| format!("pane:create add_child 失败: {e}"))?;

    state.panes.insert(id.clone(), webview);
    Ok(json!({ "id": id, "created": true }))
}
