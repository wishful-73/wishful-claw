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
    let mut builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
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
        })
        // 与主窗口共享同一个 WebView2 用户数据目录（T-249）。
        //
        // 不设的话 Tauri 会回落到 `app_local_data_dir()` =
        // `%LOCALAPPDATA%\com.wishfulwork.desktop`，而主窗口用的是
        // `<数据目录>\webview\EBWebView` —— **两个不同的 user data folder
        // 就是两套完整的浏览器进程组**。实测：建第一个 pane 就多出 6 个进程 /
        // 303 MB（browser + gpu + network + storage + crashpad + renderer），
        // 后续每个只加 1 个进程 / 52 MB。
        //
        // 同一个坑 `clipboard_window.rs:75-99` 已经踩过一遍，那里写着
        // 「隔离数据目录就废了」。pane 这里是同一个错。
        .data_directory(state.data_dir.join("webview"));

    // 参数也必须与主窗口一致：同目录 + 参数漂移 ⇒ `HRESULT(0x8007139F)`，
    // 面板直接建不出来，日志里只有一句看不懂的「组或资源的状态不是执行请求
    // 操作的正确状态」。SSoT 在 `webview_env.rs`，别在这里自己拼。
    if let Some(args) = crate::webview_env::additional_browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let webview = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width, height))
        .map_err(|e| format!("pane:create add_child 失败: {e}"))?;

    state.panes.insert(id.clone(), webview.clone());
    // T-247：面板崩了同样是「用户只看到白板、日志一句没有」，跟主窗口一视同仁。
    crate::webview_watch::install(&webview);
    Ok(json!({ "id": id, "created": true }))
}
