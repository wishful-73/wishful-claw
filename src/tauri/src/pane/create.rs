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
//!
//! ## 为什么先建在 `about:blank`，再装身份，最后才导航（T-270）
//!
//! `WebviewBuilder::user_agent()` 只落 `ICoreWebView2Settings2::SetUserAgent`，
//! **不碰 client hints**。而 `Emulation.setUserAgentOverride` 只能等 WebView2
//! 建好之后用 CDP 发 —— 可 builder 内部建完就立刻 `Navigate` 了（wry
//! `webview2/mod.rs:484` 设 Settings、`:606` 导航）。于是冷启动那条真实请求
//! 已经带着宿主原生的 `Sec-CH-UA: ..., Microsoft Edge WebView2 145, ...` 发出去，
//! 事后再 override 只对**后续**导航生效。
//!
//! 实测症状（dev 回执 BUG-A1）：面板刚开没碰 SetDevice 时 hints 漏
//! `Microsoft Edge WebView2`，切一次设备再切回 pc 反而干净 —— 两个「pc」
//! 是两套身份。
//!
//! 所以改成三段：建在 `about:blank` → `apply_user_agent`（Settings + CDP
//! override 一起装）→ 再导航真实地址。首次真实请求就带着一致的身份，
//! 不多一次对外请求（`about:blank` 不走网络）。

use rmpv::Value as MpValue;
use serde_json::json;
use serde_json::Value as JsonValue;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager};

use crate::bridge::AppState;

use super::args::{bounds_of, id_of, str_arg};
use super::cdp::apply_user_agent;
use super::events::emit_pane_event;

pub(super) fn create(app: &AppHandle, state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let id = id_of(args)?;
    let url = str_arg(args, "url").ok_or("pane:create 缺 url")?;
    let (x, y, width, height) = bounds_of(args)?;
    let user_agent = str_arg(args, "userAgent").unwrap_or_default();

    // 分步打点（T-277）：`pane:create` 一旦挂住就是「面板白板 + 工具吃满 30 秒」，
    // 而它是**同步 fn**，卡在哪一步光看调用方完全看不出来。默认静默，
    // `WISHFUL_PANE_TRACE=1` 起 dev 时逐行打时间戳。
    let pane_trace = std::env::var_os("WISHFUL_PANE_TRACE").is_some();
    let t0 = std::time::Instant::now();
    let mark = |step: &str| {
        if pane_trace {
            eprintln!("[shell][pane] {id} +{}ms {step}", t0.elapsed().as_millis());
        }
    };
    if pane_trace {
        mark(&format!("入口 url={url} size={width}x{height} at({x},{y})"));
    }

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
    // T-402：子 WebView 挂在**发起请求的那个窗口**上。
    //
    // 原来是写死的 `get_window("main")` —— 免费对话搬进独立窗口后，它会去主窗
    // 上建子 WebView：坐标、可见性全按另一扇窗的坐标轴算，用户看到的是
    // 「免费对话窗口一片空白，站点跑到主窗顶上去了」。
    //
    // 缺省值仍是 `main`：主窗的内置浏览器与旧全屏页一个参数都不改，兼容。
    let host_label = str_arg(args, "windowLabel")
        .filter(|label| !label.is_empty())
        .unwrap_or_else(|| "main".to_string());
    let window = app
        .get_window(&host_label)
        .ok_or_else(|| format!("pane:create 找不到宿主窗口 {host_label}（窗口还没建好？）"))?;
    mark("get_window(main) ok");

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
    // 先建在 about:blank：真实地址等身份装好后再导航（见文件头 T-270 那节）。
    let blank: tauri::Url = "about:blank".parse().expect("about:blank 恒合法");
    let mut builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(blank))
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
            // 两段式建窗（T-270）会先加载一次 `about:blank`。那条事件必须吞掉：
            // 渲染层的 `waitForLoad` 是「等到 did-start-loading 之后的
            // did-finish-load 才算落定」，`about:blank` 那一发正好满足条件，
            // 会让 `goto` 在真实页面还没开始时就被判成加载完 ——
            // 后续脚本跑在白板上，正是 T-263 花大力气消灭的「页面漂移」。
            if payload.url().as_str() == "about:blank" {
                return;
            }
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
        // `%LOCALAPPDATA%\com.wishfulclaw.desktop`，而主窗口用的是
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
    mark("builder ready");

    let webview = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width, height))
        .map_err(|e| format!("pane:create add_child 失败: {e}"))?;
    mark("add_child ok");

    state.panes.insert(id.clone(), webview.clone());
    mark("panes.insert ok");
    // T-247：面板崩了同样是「用户只看到白板、日志一句没有」，跟主窗口一视同仁。
    crate::webview_watch::install(&webview);
    mark("webview_watch ok");

    // 两段式身份安装（T-270）：Settings + client hints 一起装好，再导航真实地址。
    if !user_agent.is_empty() {
        if let Err(e) = apply_user_agent(&webview, &user_agent) {
            // 装不上就退回宿主身份导航 —— 用户至少有页面可看，
            // 且 hints 与 UA 仍是**同源**的（都是宿主自己的），不会自相矛盾。
            eprintln!("[shell][pane] {id} 装 UA 失败，回落宿主身份: {e}");
        }
    }
    // 导航失败要从表里摘掉：留着一个 about:blank 的空壳，
    // shim 那侧会以为面板已就绪，后续每一条命令都对着白板发。
    if let Err(e) = webview.navigate(parsed) {
        let _ = state.panes.remove(&id);
        let _ = webview.close();
        return Err(format!("pane:create 导航 {url} 失败: {e}"));
    }
    mark("navigate ok");

    Ok(json!({ "id": id, "created": true }))
}
