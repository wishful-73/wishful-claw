//! 原生子 WebView 面板（T-102）。
//!
//! ## 为什么需要这一层
//!
//! 渲染层的「内置浏览器」与「免费对话」都是 `<webview>` 自定义元素
//! （`components/layout/BrowserPanel.tsx:510`、`components/free-chat/FreeChatPage.tsx:197`）。
//! 那是 Electron 的 `webviewTag`，**WebView2 没有对应物** —— 在 Tauri 壳里
//! `document.createElement('webview')` 只是一个 `HTMLElement`，什么也不渲染。
//! CDP 实测：`customElements.get('webview') === undefined` ⇒ 两个页面都是空白。
//!
//! 这里提供 Electron 之外的**最小原生面**：由 JS polyfill（`shim/api-shim.js`）
//! 把 `<webview>` 元素的位置/可见性/导航命令翻译成下面这些 channel，
//! 壳用 `Window::add_child` 建真正的子 WebView（Windows 上是一个独立子 HWND，
//! 天然浮在宿主页面之上，滚动/层叠由我们主动同步）。
//!
//! ## 为什么不让 iframe 顶上
//!
//! DeepSeek / ChatGLM 这类站点带 `X-Frame-Options` / `frame-ancestors`，
//! iframe 会被浏览器直接拦成空白；而且 `executeJavaScript` 跨域拿不到 DOM ——
//! 内置浏览器的一半功能（元素树、抓页面 HTML、点击元素）都依赖它。
//!
//! ## channel 一览（全部 JSON，不进 MessagePack 名单）
//!
//! | channel | 参数 | 返回 |
//! |---|---|---|
//! | `pane:create` | `{ id, url, x, y, width, height }` | `{ id, created }` |
//! | `pane:set-bounds` | `{ id, x, y, width, height }` | `{ id }` |
//! | `pane:set-visible` | `{ id, visible }` | `{ id, visible }` |
//! | `pane:navigate` | `{ id, url }` | `{ id }` |
//! | `pane:reload` | `{ id }` | `{ id }` |
//! | `pane:stop` | `{ id }` | `{ id }` |
//! | `pane:eval` | `{ id, script }` | `{ id }` |
//! | `pane:zoom` | `{ id, factor }` | `{ id, factor }` |
//! | `pane:devtools` | `{ id }` | `{ id }` |
//! | `pane:close` | `{ id }` | `{ id, closed }` |
//! | `pane:state` | `{ id }` | `{ exists, url }` |
//!
//! 事件统一走 `pane:event`，载荷 `{ id, name, url?, title?, error? }`：
//! `did-start-loading` / `did-stop-loading` / `did-finish-load` / `did-fail-load` /
//! `did-navigate` / `page-title-updated` / `new-window` / `will-navigate`。
//! 名字沿用 Electron `webview` 的语义，polyfill 才能原样转发给现有渲染层代码。

use std::collections::HashMap;
use std::sync::Mutex;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager};

use crate::bridge::AppState;

/// 子 WebView 注册表。跟窗口同生命周期，放 `AppState` 而不是 static ——
/// static 在测试里没法隔离，而且它读不到具体是哪个 App 的窗口。
pub struct Panes {
    map: Mutex<HashMap<String, tauri::Webview>>,
}

impl Panes {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    fn get(&self, id: &str) -> Option<tauri::Webview> {
        self.map.lock().ok()?.get(id).cloned()
    }

    fn insert(&self, id: String, webview: tauri::Webview) {
        if let Ok(mut map) = self.map.lock() {
            map.insert(id, webview);
        }
    }

    fn remove(&self, id: &str) -> bool {
        match self.map.lock() {
            Ok(mut map) => map.remove(id).is_some(),
            Err(_) => false,
        }
    }

    /// 当前存活的面板数（`diagnostics:memory` 的 `paneCount` 读它）。
    pub fn len(&self) -> usize {
        self.map.lock().map(|m| m.len()).unwrap_or(0)
    }
}

impl Default for Panes {
    fn default() -> Self {
        Self::new()
    }
}

/// 面板 id 的准入判据。
///
/// id 会被拼进 WebView 的 label（`pane-<id>`），label 出现在 Windows 的
/// 窗口类名与调试端口里。允许任何字符就等于让渲染层往壳的内部标识里注入分隔符，
/// 所以按「字母数字 + `-` + `_`」收口，长度上限 64。
pub fn is_valid_pane_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn str_arg(args: &MpValue, key: &str) -> Option<String> {
    args.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .and_then(|(_, v)| v.as_str())
        .map(|s| s.to_string())
}

fn num_arg(args: &MpValue, key: &str) -> Option<f64> {
    let value = args
        .as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)?;
    value.as_f64().or_else(|| value.as_i64().map(|n| n as f64))
}

fn bool_arg(args: &MpValue, key: &str) -> Option<bool> {
    args.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .and_then(|(_, v)| v.as_bool())
}

/// 四个几何参数一次取齐。缺一个就报错而不是默认成 0 ——
/// 静默用 0 建出来的面板是「看不见但真的在跑」，排查时最难定位。
fn bounds_of(args: &MpValue) -> Result<(f64, f64, f64, f64), String> {
    let pick = |key: &str| num_arg(args, key).ok_or_else(|| format!("pane 参数缺 {key}"));
    Ok((pick("x")?, pick("y")?, pick("width")?, pick("height")?))
}

fn id_of(args: &MpValue) -> Result<String, String> {
    let id = str_arg(args, "id").ok_or("pane 参数缺 id")?;
    if !is_valid_pane_id(&id) {
        return Err(format!("pane id 非法: {id}"));
    }
    Ok(id)
}

fn emit_pane_event(app: &AppHandle, id: &str, name: &str, extra: JsonValue) {
    let mut payload = match extra {
        JsonValue::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    payload.insert("id".into(), json!(id));
    payload.insert("name".into(), json!(name));
    // 裸 JSON 事件：polyfill 用原生 `listen` 收，不经 MessagePack 名单。
    let _ = app.emit("pane:event", JsonValue::Object(payload));
}

/// 分派入口。返回 `None` 表示「不是 panel 的 channel」，交回 bridge 继续。
pub fn handle(
    app: &AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    if !is_pane_channel(channel) {
        return None;
    }

    Some(match channel {
        "pane:create" => create(app, state, args),
        "pane:set-bounds" => with_pane(state, args, |wv| {
            let (x, y, width, height) = bounds_of(args)?;
            wv.set_position(LogicalPosition::new(x, y))
                .map_err(|e| format!("pane set_position: {e}"))?;
            wv.set_size(LogicalSize::new(width, height))
                .map_err(|e| format!("pane set_size: {e}"))?;
            Ok(json!({ "id": id_of(args)? }))
        }),
        "pane:set-visible" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let visible = bool_arg(args, "visible").ok_or("pane:set-visible 缺 visible")?;
            if visible {
                wv.show().map_err(|e| format!("pane show: {e}"))?;
            } else {
                wv.hide().map_err(|e| format!("pane hide: {e}"))?;
            }
            Ok(json!({ "id": id, "visible": visible }))
        }),
        "pane:navigate" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let url = str_arg(args, "url").ok_or("pane:navigate 缺 url")?;
            let parsed: tauri::Url = url
                .parse()
                .map_err(|e| format!("pane:navigate url 非法 {url}: {e}"))?;
            wv.navigate(parsed).map_err(|e| format!("pane navigate: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        "pane:reload" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            wv.reload().map_err(|e| format!("pane reload: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        "pane:stop" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            // WebView2 的 Stop 对应物：`window.stop()` 是 DOM 层最接近的语义，
            // wry 没有暴露 ICoreWebView2::Stop。
            wv.eval("window.stop()").map_err(|e| format!("pane stop: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        "pane:eval" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let script = str_arg(args, "script").ok_or("pane:eval 缺 script")?;
            wv.eval(script).map_err(|e| format!("pane eval: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        "pane:zoom" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let factor = num_arg(args, "factor").ok_or("pane:zoom 缺 factor")?;
            if !(0.25..=5.0).contains(&factor) {
                return Err(format!("pane:zoom factor 越界: {factor}"));
            }
            wv.set_zoom(factor).map_err(|e| format!("pane zoom: {e}"))?;
            Ok(json!({ "id": id, "factor": factor }))
        }),
        "pane:devtools" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            // `open_devtools` 只在 `devtools` feature 下存在。默认（含 release）没有这个
            // feature，直接调会 E0599 编译失败 —— 这是本仓第一次真跑 `tauri build`
            // 才暴露出来的：此前只 debug build，debug 默认带你 devtools。
            //
            // 生产包里开 devtools 本来也不该有（用户拿到手没有 F12 的意义），
            // 所以这里显式返回一个可读的错误，而不是编不进去。
            #[cfg(feature = "devtools")]
            {
                wv.open_devtools();
                Ok(json!({ "id": id }))
            }
            #[cfg(not(feature = "devtools"))]
            {
                let _ = wv;
                Err(format!("pane:devtools 在未启用 devtools feature 的构建中不可用: {id}"))
            }
        }),
        // ── 导航历史：wry 没有暴露 GoBack/CanGoBack，只能摸 WebView2 的 COM ──
        //
        // 为什么不用 `history.back()`：那是页面内 JS 的历史，跟 WebView2 的导航栈
        // 不是一回事 —— 跨站跳转后 `history.back()` 常常被浏览器忽略（安全限制），
        // 表现就是「后退按钮时灵时不灵」。
        "pane:go-back" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            call_core(wv, |core| unsafe {
                core.GoBack().map_err(|e| format!("pane GoBack: {e}"))
            })?;
            Ok(json!({ "id": id }))
        }),
        "pane:go-forward" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            call_core(wv, |core| unsafe {
                core.GoForward().map_err(|e| format!("pane GoForward: {e}"))
            })?;
            Ok(json!({ "id": id }))
        }),
        "pane:nav-state" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let (can_back, can_forward) = call_core(wv, |core| unsafe {
                // 这两个是 out-param 风格（`windows` 的 Win32 绑定），没有返回值可取。
                use windows::core::BOOL;
                let mut back = BOOL::default();
                core.CanGoBack(&mut back)
                    .map_err(|e| format!("CanGoBack: {e}"))?;
                let mut forward = BOOL::default();
                core.CanGoForward(&mut forward)
                    .map_err(|e| format!("CanGoForward: {e}"))?;
                Ok((back.as_bool(), forward.as_bool()))
            })?;
            Ok(json!({
                "id": id,
                "url": wv.url().map(|u| u.to_string()).unwrap_or_default(),
                "canGoBack": can_back,
                "canGoForward": can_forward,
            }))
        }),
        "pane:focus" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            wv.set_focus().map_err(|e| format!("pane focus: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        // `executeJavaScript` 的返回值要回到渲染层：`eval_with_callback` 在主线程上
        // 拿到结果字符串，再用事件送回（载荷带 requestId 做配对）。
        "pane:eval-async" => {
            let id = match id_of(args) {
                Ok(id) => id,
                Err(e) => return Some(Err(e)),
            };
            let script = match str_arg(args, "script") {
                Some(s) => s,
                None => return Some(Err("pane:eval-async 缺 script".into())),
            };
            let request_id = str_arg(args, "requestId").unwrap_or_default();
            let webview = match state.panes.get(&id) {
                Some(wv) => wv,
                None => return Some(Err(format!("pane 不存在: {id}"))),
            };
            let app_for_callback = app.clone();
            let id_for_callback = id.clone();
            let eval = webview
                .eval_with_callback(script, move |result| {
                    emit_pane_event(
                        &app_for_callback,
                        &id_for_callback,
                        "eval-result",
                        json!({ "requestId": request_id, "result": result }),
                    );
                });
            if let Err(e) = eval {
                return Some(Err(format!("pane eval_with_callback: {e}")));
            }
            Ok(json!({ "id": id }))
        },
        "pane:close" => {
            let id = match id_of(args) {
                Ok(id) => id,
                Err(e) => return Some(Err(e)),
            };
            // 先关 WebView 再摘表：反过来会让 `set_bounds` 之类拿到死句柄。
            if let Some(wv) = state.panes.get(&id) {
                let _ = wv.close();
            }
            Ok(json!({ "id": id, "closed": state.panes.remove(&id) }))
        }
        "pane:state" => match id_of(args).ok().and_then(|id| state.panes.get(&id)) {
            Some(wv) => Ok(json!({
                "exists": true,
                "url": wv.url().map(|u| u.to_string()).unwrap_or_default(),
            })),
            None => Ok(json!({ "exists": false })),
        },
        _ => return None,
    })
}

/// 取面板 → 执行 → 包一层统一的「面板不存在」错误。
fn with_pane(
    state: &AppState,
    args: &MpValue,
    f: impl FnOnce(&tauri::Webview) -> Result<JsonValue, String>,
) -> Result<JsonValue, String> {
    let id = id_of(args)?;
    let webview = state
        .panes
        .get(&id)
        .ok_or_else(|| format!("pane 不存在: {id}"))?;
    f(&webview)
}

/// 直接调 WebView2 的 COM 接口（`GoBack` / `CanGoBack` 这类 wry 没暴露的能力）。
///
/// `with_webview` 只接受「无返回值」的闭包，所以结果用 channel 带回来。
/// **不能在主线程调用**：它会 `run_on_main_thread` 再同步等回调，主线程上等自己 = 死锁。
/// 目前唯一的调用点是 `bridge_invoke` 的分派，跑在 async 运行时线程上，安全。
#[cfg(target_os = "windows")]
fn call_core<T, F>(webview: &tauri::Webview, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(
            &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
        ) -> Result<T, String>
        + Send
        + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    webview
        .with_webview(move |platform| {
            let outcome = unsafe {
                let controller = platform.controller();
                match controller.CoreWebView2() {
                    Ok(core) => f(&core),
                    Err(e) => Err(format!("CoreWebView2: {e}")),
                }
            };
            let _ = tx.send(outcome);
        })
        .map_err(|e| format!("with_webview: {e}"))?;

    rx.recv().map_err(|e| format!("with_webview 回调丢失: {e}"))?
}

#[cfg(not(target_os = "windows"))]
fn call_core<T, F>(_webview: &tauri::Webview, _f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&()) -> Result<T, String> + Send + 'static,
{
    Err("导航历史只实现了 Windows（WebView2 COM）".to_string())
}

fn create(app: &AppHandle, state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pane_ids_accept_safe_labels_only() {
        assert!(is_valid_pane_id("browser-main"));
        assert!(is_valid_pane_id("freechat_deepseek1"));
        assert!(!is_valid_pane_id(""));
        assert!(!is_valid_pane_id("a b"));
        assert!(!is_valid_pane_id("pane/1"));
        assert!(!is_valid_pane_id("主面板"));
        assert!(!is_valid_pane_id(&"x".repeat(65)));
    }

    #[test]
    fn bounds_require_all_four_numbers() {
        let args = rmpv::Value::Map(vec![
            (rmpv::Value::from("x"), rmpv::Value::from(10)),
            (rmpv::Value::from("y"), rmpv::Value::from(20)),
            (rmpv::Value::from("width"), rmpv::Value::from(300)),
        ]);
        let err = bounds_of(&args).unwrap_err();
        assert!(err.contains("height"), "缺 height 必须点名: {err}");

        let args = rmpv::Value::Map(vec![
            (rmpv::Value::from("x"), rmpv::Value::from(10.5)),
            (rmpv::Value::from("y"), rmpv::Value::from(20)),
            (rmpv::Value::from("width"), rmpv::Value::from(300)),
            (rmpv::Value::from("height"), rmpv::Value::from(400.25)),
        ]);
        assert_eq!(bounds_of(&args).unwrap(), (10.5, 20.0, 300.0, 400.25));
    }

    #[test]
    fn non_pane_channels_are_not_claimed() {
        // 前缀守卫：少了这行，`pane:*` 之外的一切都会被这一层认领成 None 之外的东西。
        assert!(!crate::pane::is_pane_channel("browser:clear-cache"));
        assert!(crate::pane::is_pane_channel("pane:create"));
    }
}

/// 前缀判据单独抽出来，方便单测钉住（T-014 的教训：多模块串联分派里，
/// 每个模块入口第一行必须是前缀守卫）。
pub fn is_pane_channel(channel: &str) -> bool {
    channel.starts_with("pane:")
}
