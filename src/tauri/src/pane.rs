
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
//! | `pane:reload-ignoring-cache` | `{ id }` | `{ id }` |
//! | `pane:stop` | `{ id }` | `{ id }` |
//! | `pane:eval` | `{ id, script }` | `{ id }` |
//! | `pane:zoom` | `{ id, factor }` | `{ id, factor }` |
//! | `pane:set-user-agent` | `{ id, userAgent }` | `{ id, userAgent }` |
//! | `pane:devtools` | `{ id }` | `{ id }` |
//! | `pane:close` | `{ id }` | `{ id, closed }` |
//! | `pane:state` | `{ id }` | `{ exists, url }` |
//!
//! 事件统一走 `pane:event`，载荷 `{ id, name, url?, title?, error? }`：
//! `did-start-loading` / `did-stop-loading` / `did-finish-load` / `did-fail-load` /
//! `did-navigate` / `page-title-updated` / `new-window` / `will-navigate`。
//! 名字沿用 Electron `webview` 的语义，polyfill 才能原样转发给现有渲染层代码。
//!
//! ## 不在这张表里的两条（走 `browser:*` 名字，由 bridge 转发进来）
//!
//! `browser:set-device` / `browser:clear-cache` 是渲染层原本就有的通道名，
//! 参数是 `{ webContentsId }` 而不是 `{ id }`。它们由 `bridge.rs` 转调
//! [`set_device`] / [`clear_cache`]，不进 `is_pane_channel` —— 那样会多出
//! 一套入口，且 `pane.rs` 的测试已经钉住 `browser:clear-cache` 不是 pane 通道。

mod args;
mod cdp;
mod create;
mod events;
mod registry;

// `bridge.rs` 拿 `Panes` 建 AppState；`main.rs` 直接 `pane::Panes::new()`。
pub use registry::Panes;
// `browser:set-device` / `browser:clear-cache` 由 `bridge/local_channel.rs` 转调，
// 不进 `is_pane_channel` —— 那样会多出一套入口。
pub use cdp::{clear_cache, clear_cookies, set_device};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::{AppHandle, LogicalPosition, LogicalSize};

use crate::bridge::AppState;

use args::{bool_arg, bounds_of, id_of, num_arg, str_arg};
use cdp::{call_core, capture_png, eval_script, reload_ignoring_cache, set_user_agent};
use create::create;
use events::emit_pane_event;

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

    // T-410 打点：通道级“进/出”。为什么两行都要记 —— 挂住不返回的那个请求
    // **永远走不到结束那一行**，只记结束就分不清“没发出去”还是“发出去了没人应”。
    //
    // 只挑少数关键通道（建窗/导航/截图/eval/关窗），不记 `pane:set-bounds`：
    // 那个拖分隔条时每 30ms 一条，全记等于灌水。
    let started = std::time::Instant::now();
    let trace_id = str_arg(args, "id").unwrap_or_default();
    let traced = matches!(
        channel,
        "pane:capture"
            | "pane:create"
            | "pane:navigate"
            | "pane:eval"
            | "pane:eval-async"
            | "pane:close"
    );
    if traced {
        crate::log::log_from("pane", &format!("-> {channel} {trace_id}"));
    }

    let out = match channel {
        "pane:create" => create(app, state, args),
        "pane:set-bounds" => with_pane(state, args, |wv| {
            let (x, y, width, height) = bounds_of(args)?;
            // T-410 打点：**零尺寸是异常态**，而且它是「收起右栏」这条路上的常态 ——
            // shim 的 `__syncPaneFromLayout` 用 `getBoundingClientRect()` 直接算，
            // 父容器宽度归零它就发 `width:0 height:0` 过来，这里原样 `set_size`。
            //
            // 为什么只记零尺寸：非零尺寸每 30ms 都可能变（滚动、拖拽分隔条），
            // 全记等于给日志灌水；而「什么时候变成 0」正是 T-410 要定的事实。
            if width <= 0.0 || height <= 0.0 {
                crate::log::log_from(
                    "pane",
                    &format!(
                        "{} set-bounds 零尺寸 {width}x{height} @({x},{y}) —— 收起/隐藏路径",
                        id_of(args).unwrap_or_default(),
                    ),
                );
            }
            wv.set_position(LogicalPosition::new(x, y))
                .map_err(|e| format!("pane set_position: {e}"))?;
            wv.set_size(LogicalSize::new(width, height))
                .map_err(|e| format!("pane set_size: {e}"))?;
            Ok(json!({ "id": id_of(args)? }))
        }),
        "pane:set-visible" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let visible = bool_arg(args, "visible").ok_or("pane:set-visible 缺 visible")?;
            // T-410：可见性翻转是截图事故的另一半条件（「收起」= 零尺寸 + hidden）。
            // 次数很少（只在翻转时发），全记不心疼。
            let size = wv
                .size()
                .map(|s| format!("{}x{}", s.width, s.height))
                .unwrap_or_else(|e| format!("?({e})"));
            crate::log::log_from("pane", &format!("{id} set-visible={visible} size={size}"));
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
        // T-578：`webview.reloadIgnoringCache()` 的落地。
        //
        // 为什么不能复用 `pane:reload`：wry 的 `Webview::reload()` 到底吃不吃缓存
        // 取决于 WebView2 实现细节，文档没承诺；而 S-220 的语义是**必须**绕过
        // （本地开发服务器只给 `Last-Modified` 时，条件请求会停在 304）。
        //
        // 三步顺序不能换：先禁缓存（``setCacheDisabled`` 影响的是**下一次**请求
        // 的缓存决策），再 `Page.reload{ignoreCache}`，最后恢复 —— 恢复放在
        // reload **之后**，因为 reload 是异步发起的，提前恢复会让主文档那次请求
        // 重新走缓存。恢复失败只记日志，不回滚整个操作：用户要的是「页面刷新了」。
        "pane:reload-ignoring-cache" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            reload_ignoring_cache(wv)?;
            Ok(json!({ "id": id }))
        }),
        "pane:stop" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            // WebView2 的 Stop 对应物：`window.stop()` 是 DOM 层最接近的语义，
            // wry 没有暴露 ICoreWebView2::Stop。
            // T-245：同 `pane:eval`，走 CDP，别用 wry 的 `eval`。
            eval_script(wv, "window.stop()").map_err(|e| format!("pane stop: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        "pane:eval" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let script = str_arg(args, "script").ok_or("pane:eval 缺 script")?;
            // T-245：wry 的 `eval` 走 `ExecuteScript`，导航后的新文档还没就绪时
            // 脚本会被静默吞掉 —— 调用方是 fire-and-forget，连报错都收不到。
            // 改走 CDP `Runtime.evaluate`。这里同样不看结果，但失败要留痕。
            if let Err(e) = eval_script(wv, &script) {
                eprintln!("[shell][pane] {id} eval 失败: {e}");
            }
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
        "pane:set-user-agent" => set_user_agent(state, args),
        // T-263（BUG-1）：截图整条通道原来不存在 —— 渲染层调 `capturePage()`，
        // shim 没有这个方法，直接 TypeError。这是 Electron `webContents` 的 API，
        // WebView2 的对应物是 CDP `Page.captureScreenshot`。
        //
        // T-410 打点：进 CDP 之前把「此刻 pane 多大」记下来。这是**唯一**能证明
        // 「截图是在 0x0 / hidden 的 pane 上跑的」的证据 —— 否则事后只能看
        // 事后尺寸（那时候面板可能已经被用户重新展开了），时间线就断了。
        // 这里**不加守卫**：零尺寸照截，行为一字不改，先拿事实。
        "pane:capture" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            let size = wv.size().map_err(|e| format!("pane 尺寸: {e}"))?;
            let started = std::time::Instant::now();
            crate::log::log_from(
                "pane",
                &format!("{id} capture 开始 size={}x{}", size.width, size.height),
            );
            // T-410：尺寸为 0 的 pane 上跑 `Page.captureScreenshot` **永远不回调**
            // —— 实测 8 秒无回执（requirements/T-410.md §八）。它不是「截出一张空图」，
            // 而是把这个 pane 的命令队列永久挂住（shim 的 __chain 串行，同一条需求单里写的）。
            // 所以这里直接拒，并把理由写清楚给 agent 看：面板收起时没有内容可截。
            if size.width == 0 || size.height == 0 {
                crate::log::log_from(
                    "pane",
                    &format!("{id} capture 拒绝：面板尺寸为 0（收起/隐藏中）"),
                );
                return Err("面板已收起（尺寸为 0），没有内容可截图；请先展开右侧面板再截".into());
            }
            let result = capture_png(wv);
            let elapsed = started.elapsed().as_millis();
            match &result {
                Ok(v) => {
                    let w = v.get("width").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    let h = v.get("height").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    crate::log::log_from(
                        "pane",
                        &format!("{id} capture 完成 {elapsed}ms 图 {w}x{h}"),
                    );
                }
                Err(e) => crate::log::log_from(
                    "pane",
                    &format!("{id} capture 失败 {elapsed}ms: {e}"),
                ),
            }
            result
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
                // T-268：**不能再裸调 `wv.url()`**，原因见 `webview_url`。
                "url": webview_url(wv).unwrap_or_default(),
                // T-263：标题也现取。`page-title-updated` 事件是**异步**送的，
                // 常与 `did-stop-loading` 抢先后 —— 回执如果读渲染层 store，
                // 拿到的可能还是上一页的标题（BUG-4）。WebView2 的
                // `DocumentTitle` 是同步属性，此刻一定已是当前文档的。
                "title": document_title(wv).unwrap_or_default(),
                "canGoBack": can_back,
                "canGoForward": can_forward,
            }))
        }),
        "pane:focus" => with_pane(state, args, |wv| {
            let id = id_of(args)?;
            wv.set_focus().map_err(|e| format!("pane focus: {e}"))?;
            Ok(json!({ "id": id }))
        }),
        // `executeJavaScript` 的返回值要回到渲染层：取回执后用事件送回
        // （载荷带 requestId 做配对）。T-245 起改由 CDP 同步取回，
        // 不再依赖 `eval_with_callback` —— wry 那条路在导航后的第一次必丢回调。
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

            // 失败也必须回一条事件：shim 那侧按 requestId 挂着 10 秒超时，
            // 不回等于让它干等十秒，正好是这次要消灭的行为。
            let payload = match eval_script(&webview, &script) {
                Ok(result) => json!({ "requestId": request_id, "result": result }),
                Err(e) => json!({
                    "requestId": request_id,
                    "result": "null",
                    "error": e,
                }),
            };
            emit_pane_event(app, &id, "eval-result", payload);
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
                "url": webview_url(&wv).unwrap_or_default(),
            })),
            None => Ok(json!({ "exists": false })),
        },
        _ => return None,
    };

    if traced {
        let ms = started.elapsed().as_millis();
        match &out {
            Ok(_) => crate::log::log_from("pane", &format!("<- {channel} {trace_id} ok {ms}ms")),
            Err(e) => {
                crate::log::log_from("pane", &format!("<- {channel} {trace_id} err {ms}ms: {e}"))
            }
        }
    }
    Some(out)
}

/// 同步读当前文档标题（T-263，修 BUG-4）。
///
/// `ICoreWebView2::DocumentTitle` 是**立即返回的属性**，不像
/// `page-title-updated` 那样要等 WebView2 派发回调 —— 所以它在
/// `did-stop-loading` 之后立刻读，拿到的就是当前文档的标题，不会是上一页的。
///
/// 读不到（面板已销毁 / COM 失败）返回 `None`，调用方退化成空串。
/// 这里**不 panic 也不报错**：标题只是个附加信息，取不到不该把整条
/// `pane:nav-state` 拖下水 —— 它同时还在回 URL 和前进后退状态。
fn document_title(webview: &tauri::Webview) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        call_core(webview, |core| unsafe {
            // `DocumentTitle` 是 out-param 风格（`Result<()>` + `*mut PWSTR`），
            // 不是返回值 —— 与 `CanGoBack` 同一类签名，别照返回值写。
            let mut raw = windows::core::PWSTR::null();
            core.DocumentTitle(&mut raw)
                .map_err(|e| format!("DocumentTitle: {e}"))?;
            if raw.is_null() {
                return Ok(String::new());
            }
            // `take_pwstr` 会连同 CoTaskMemFree 一起做掉 —— 手写 `to_string`
            // 再加 `CoTaskMemFree` 要引 `Win32_System_Com` feature，白加一个依赖项。
            Ok(webview2_com::take_pwstr(raw))
        })
        .ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = webview;
        None
    }
}

/// 现取当前文档 URL（T-268，修「浏览器工具全部卡死」）。
///
/// ## 为什么不能直接 `wv.url()`
///
/// `tauri::Webview::url()` 在 Windows 上前直落到 `wry` 的
/// `url_from_webview()`，它做的事是裸调 `ICoreWebView2::Source(&mut pwstr)` ——
/// **一次跨公寓的 COM 调用，没有 `with_webview` 调度**。
///
/// `bridge_invoke` 是 `async fn`，跑在 tokio 的工作线程上。那个线程没有
/// `CoInitializeEx`，COM 会把这次调用封送到 UI 线程再等回来；而壳侧的其他
/// 通道（`pane:focus` / `pane:zoom`）此刻正占着 UI 线程做自己的事 ——
/// 于是这次 `Source()` **永久挂着，不返回也不报错**。
///
/// 实测（2026-11-11，dev 壳 PID 24492，CDP 9334）：
///
/// | 通道 | 结果 |
/// |---|---|
/// | `pane:focus`（`set_focus`） | 13 ms ✅ |
/// | `pane:zoom`（`set_zoom`） | 9 ms ✅ |
/// | `pane:state`（含 `wv.url()`） | **> 5 s 超时** ❌ |
/// | `pane:nav-state`（含 `wv.url()`） | **> 5 s 超时** ❌ |
///
/// 死的只有这两条，共同点就是 `wv.url()`。这也是「浏览器早就加载完了、
/// agent 还在干等工具结果」以及「内置浏览器一开就黑屏」的直接成因：
/// shim 的 `__send` 是**串行链**，第一条 `getLiveLocation()`（→`pane:nav-state`）
/// 挂死，后面所有 `pane:*` 全部堵在队里，`capturePage` / `executeJavaScript`
/// 一个都轮不上。
///
/// ## 修法
///
/// 与 `document_title` 完全同一个套路：走 `call_core`，在 UI 线程的闭包里读
/// `Source()`，结果用 channel 带回来。`core` 是在 UI 线程上拿到的接口指针，
/// 在它自己的公寓里调用，不会重启封送。
fn webview_url(webview: &tauri::Webview) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        call_core(webview, |core| unsafe {
            let mut raw = windows::core::PWSTR::null();
            core.Source(&mut raw).map_err(|e| format!("Source: {e}"))?;
            if raw.is_null() {
                return Ok(String::new());
            }
            // 与 `document_title` 同一个收尾：`take_pwstr` 顺手 CoTaskMemFree。
            Ok(webview2_com::take_pwstr(raw))
        })
        .ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = webview;
        None
    }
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

/// 前缀判据单独抽出来，方便单测钉住（T-014 的教训：多模块串联分派里，
/// 每个模块入口第一行必须是前缀守卫）。
pub fn is_pane_channel(channel: &str) -> bool {
    channel.starts_with("pane:")
}

#[cfg(test)]
mod tests;
