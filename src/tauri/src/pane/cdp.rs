//! WebView2 的 COM / CDP 直调（T-239）。
//!
//! 超标待拆分（2026-11-11，行数以实际为准）：按「传输层 vs 命令层」拆成两个文件 ——
//! `pane/cdp/transport.rs` 放 `call_core` / `call_cdp` / `eval_script` / `capture_png` /
//! `png_dimensions` / `parse_viewport_size`（只管怎么跟 WebView2 说话，不懂业务语义）；
//! `pane/cdp/commands.rs` 放 `set_device` / `clear_cache` / `clear_cookies` /
//! `set_user_agent` / `apply_user_agent` / `user_agent_metadata` / `empty_user_agent_metadata` /
//! `regex_ver`（只调传输层，不碰 COM 细节）。`cdp.rs` 退化成模块根，只留文档与 re-export。
//! 未在本轮拆的原因：这两个文件被 dev 壳占用的 exe 锁着，改 Rust 要重编才能验，
//! 而本轮是文档 + 量具轮，不把未编译验证的 Rust 改动留在树上。
//!
//! ## `call_core` 不能在主线程调
//!
//! `with_webview` 只接受「无返回值」的闭包，所以结果用 channel 带回来。
//! 它会 `run_on_main_thread` 再同步等回调 —— **在主线程上等自己 = 死锁**。
//! 目前唯一调用点是 `bridge_invoke` 的分派，跑在 async 运行时线程上，安全。
//!
//! ## `call_cdp` 为什么不能复用 `call_core` 的等法
//!
//! `ICoreWebView2::CallDevToolsProtocolMethod` 是**异步**的：结果通过 completion
//! handler 回来，而 WebView2 派发回调的方式是 `PostMessage` 到自己的 UI 线程。
//! `with_webview` 的闭包**本来就跑在 UI 线程**上，在闭包里 `recv()` 等回调
//! 等于等自己把消息泵出来 —— 必死锁。所以必须用 `wait_with_pump`，
//! 它在等结果的间隙不停 `GetMessage` + `DispatchMessage`。
//!
//! ## 清缓存为什么不用 `ClearBrowsingData`
//!
//! `ICoreWebView2_19::ClearBrowsingData` 是**整个 profile 级**的：一次清掉所有面板、
//! 所有站点的缓存，还可能连带登录态。Electron 侧 `target.session.clearCache()`
//! 作用域是**单个 webContents**，对应 CDP 的 `Network.clearBrowserCache`。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::AppState;

use super::args::{id_of, nested_num_arg, str_arg};
use super::with_pane;

/// 直接调 WebView2 的 COM 接口（`GoBack` / `CanGoBack` 这类 wry 没暴露的能力）。
///
/// `with_webview` 只接受「无返回值」的闭包，所以结果用 channel 带回来。
/// **不能在主线程调用**：它会 `run_on_main_thread` 再同步等回调，主线程上等自己 = 死锁。
/// 目前唯一的调用点是 `bridge_invoke` 的分派，跑在 async 运行时线程上，安全。
#[cfg(target_os = "windows")]
pub(super) fn call_core<T, F>(webview: &tauri::Webview, f: F) -> Result<T, String>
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

/// 调一条 CDP 方法，返回它的 JSON 结果（无结果时是空串）。
///
/// ## 为什么不能直接复用 `call_core`
///
/// `ICoreWebView2::CallDevToolsProtocolMethod` 是**异步**的：结果通过一个
/// completion handler 回来，而 WebView2 派发回调的方式是 `PostMessage` 到自己
/// 的 UI 线程（`webview2-com` 的 `lib.rs:52-59` 有原文）。
///
/// `with_webview` 的闭包**本来就跑在 UI 线程**上。在闭包里 `recv()` 等回调，
/// 等于等自己把消息泵出来 —— 必死锁。所以这里必须用 `wait_with_pump`：
/// 它在等结果的间隙不停 `GetMessage` + `DispatchMessage`，回调才有机会进来。
///
/// ## 为什么清缓存不用 `ClearBrowsingData`
///
/// `ICoreWebView2_19::ClearBrowsingData` 是**整个 profile 级**的：一次会清掉
/// 所有面板、所有站点的缓存，还可能连带登录态。Electron 侧
/// `target.session.clearCache()` 的作用域是**单个 webContents**，对应到 CDP 就是
/// `Network.clearBrowserCache`。语义要一致，所以走 CDP。
#[cfg(target_os = "windows")]
pub(super) fn call_cdp(webview: &tauri::Webview, method: &str, params: &str) -> Result<String, String> {
    use webview2_com::{wait_with_pump, CallDevToolsProtocolMethodCompletedHandler};
    use windows::core::HSTRING;

    let method_h = HSTRING::from(method);
    let params_h = HSTRING::from(params);
    let label = method.to_string();

    call_core(webview, move |core| unsafe {
        let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
            move |hr: windows::core::Result<()>, result_json: String| {
                let _ = tx.send(match hr {
                    Ok(()) => Ok(result_json),
                    Err(e) => Err(format!("CDP 调用失败: {e}")),
                });
                Ok(())
            },
        ));

        core.CallDevToolsProtocolMethod(&method_h, &params_h, &handler)
            .map_err(|e| format!("CallDevToolsProtocolMethod: {e}"))?;

        wait_with_pump(rx).map_err(|e| format!("CDP 等回调: {e}"))?
    })
    .map_err(|e| format!("{label}: {e}"))
}

#[cfg(not(target_os = "windows"))]
pub(super) fn call_cdp(_webview: &tauri::Webview, method: &str, _params: &str) -> Result<String, String> {
    Err(format!("{method} 只实现了 Windows（WebView2 CDP）"))
}

/// `pane:eval` / `pane:eval-async` 的落地（T-245）。
///
/// ## 为什么不用 wry 的 `eval` / `eval_with_callback`
///
/// 实测（`pane-eval-navswitch.mjs`）：**每次新建面板、导航、reload 之后的第一次**
/// `eval_with_callback` 必超时约 5 秒，第二次起 9~12ms。wry 的脚本注入走
/// `ICoreWebView2::ExecuteScript`，新文档还没就绪时脚本进不了渲染进程，
/// 回调要等一个固定窗口才回来 —— 在 shim 的 10 秒兜底之内，表现就是
/// 「导航后第一次操作必卡 5 秒」。
///
/// 后果不止是慢：agent 判定失败重试，旧回调仍挂在 wry 里不释放，
/// 待完成请求越积越多（实测 `wire=266`），最终 WebView2 进程组崩、主窗体黑屏。
/// 详见 `docs/plans/t3-iter-3/requirements/T-245.md` §八。
///
/// CDP 的 `Runtime.evaluate` 由渲染进程直接执行，导航后立刻可用。
///
/// ## 返回值的形状要对齐 `eval_with_callback`
///
/// wry 的回调给的是 **JSON 字符串**（`Result<String>`），shim 侧
/// `JSON.parse` 一次后 resolve。CDP 的回执是
/// `{"result":{"result":{"type":"string","value":"…"}}}` —— 这里取出
/// `result.result.value` 再用 `serde_json::to_string` 包回字符串，
/// shim 那层一个字都不用改。
///
/// ## 为什么同步阻塞是可以接受的
///
/// 调用方跑在 `bridge_invoke` 的 async 运行时线程上，不是 UI 线程，
/// 所以不会死锁。代价是最多阻塞到脚本执行完 —— 调用方全是「读 DOM /
/// 点元素」这类同步脚本，实测 9~12ms。`awaitPromise` 那条路另有
/// `timeout` 兜底，不会无限等。
pub(super) fn eval_script(webview: &tauri::Webview, script: &str) -> Result<String, String> {
    let params = json!({
        "expression": script,
        // 不展开成对象图：调用方拿到的就是 JSON 能表达的形态
        "returnByValue": true,
        // Electron 的 `executeJavaScript` 会等 Promise，对齐它
        "awaitPromise": true,
        // 少数站点脚本要用户手势（剪贴板、全屏），没有会抛 NotAllowedError
        "userGesture": true,
        // 只对 `awaitPromise` 生效：脚本返回的 Promise 超过这个时长直接抛
        // TimeoutError，由**渲染进程**自己断。
        //
        // T-281：从 10000 降到 4000。原因是 10 秒不是「等一会儿」那么轻：
        // [`call_cdp`] 在 **UI 线程**上 `wait_with_pump` 等回调，这 10 秒里
        // UI 线程一直在 pump 并重入派发消息。实测后果是**次生灾害**——
        // `browser-input-tools.mjs` 里 Scroll 吃满 10 秒超时之后，紧接着的
        // `pane:create` 就在 `add_child` 上**永久阻塞**（TRACE 打点停在
        // `builder ready` 之后，再无线程推进），整个壳的 pane 通道废掉。
        //
        // 注入脚本的正常耗时是毫秒级（Click/Type/Evaluate 实测 5~20ms），
        // 4 秒对「抓整页 HTML 转 markdown」这种大活也够。缩短它等于缩短
        // 状态被搞坏的窗口。
        "timeout": 4000,
    })
    .to_string();

    let raw = call_cdp(webview, "Runtime.evaluate", &params)?;
    let parsed: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Runtime.evaluate 回执非 JSON: {e}"))?;

    // 回执有几层取决于 SDK：`CallDevToolsProtocolMethod` 给的是 CDP 响应体，
    // 可能是 `{"result":{"type":"string","value":"…"}}`（只到 result），
    // 也可能是 `{"id":1,"result":{"result":{…}}}`（完整响应）。
    // `Runtime.evaluate` 的结果对象**一定带 `type` 字段**，用这个判断，
    // 不靠数层数 —— 数层数会在「脚本自己返回一个叫 result 的对象」时误判。
    let container = parsed.get("result").unwrap_or(&parsed);
    let body = if container.get("type").is_some() {
        container
    } else {
        container.get("result").unwrap_or(container)
    };

    // 脚本自己抛了：WebView2 的 `ExecuteScript` 在这种情况下同样给 `Ok`，
    // 结果是 `null`。保持一样的形状，别把异常文本当成结果值塞给调用方
    // —— 那会让 `JSON.parse` 之后拿到一句错误信息。异常只进壳日志。
    if container.get("exceptionDetails").is_some() || parsed.get("exceptionDetails").is_some() {
        let brief: String = raw.chars().take(400).collect();
        eprintln!("[shell][pane] eval 脚本抛异常: {brief}");
        return Ok("null".into());
    }

    let value = body.get("value").cloned().unwrap_or(serde_json::Value::Null);
    serde_json::to_string(&value).map_err(|e| format!("eval 结果序列化失败: {e}"))
}

#[cfg(not(target_os = "windows"))]
pub(super) fn eval_script(_webview: &tauri::Webview, _script: &str) -> Result<String, String> {
    Err("pane:eval 只实现了 Windows（WebView2 CDP）".into())
}

/// `pane:capture`：把当前视口截成 PNG，交给渲染层（T-263）。
///
/// ## 为什么走 CDP 而不是 `ICoreWebView2::CapturePreview`
///
/// `CapturePreview` 要自己准备 `IStream`：写 PNG 编码器、写流、读流三件套
/// 全得手写。CDP 的 `Page.captureScreenshot` 一次调用就回 base64 PNG，
/// 而且已经在 [`call_cdp`] 里趟平了「UI 线程 + 消息泵」那个死锁坑。
///
/// ## 尺寸为什么单独查一次
///
/// `captureScreenshot` 的回执里只有图片字节，没有宽高。渲染层
/// `executeBrowserScreenshot` 拿 `nativeImage.getSize()` 拼文案，那是**同步**
/// 调用，等不了 shim 异步解码。所以这里顺手取一次 `Page.getLayoutMetrics`。
///
/// 给的是 **CSS 像素**（`cssVisualViewport`），不是设备像素。`capturePage`
/// 在 Electron 上有 DPR 时给设备像素，但那点差异只影响一句文案，不值得为它
/// 再跑一次 `Runtime.evaluate('devicePixelRatio')`。
///
/// ## 白图检测暂时降级
///
/// `toBitmap()` 是同步 API，PNG 在这里是编码后的字节，壳侧不解码。
/// 渲染层那条路径会拿到空位图 ⇒ 白图警告不触发（见 T-263 §五）。
/// 宁可漏报也不误报 —— 与 `browser-screenshot-blank.ts` 自己的取舍一致。
pub(super) fn capture_png(webview: &tauri::Webview) -> Result<JsonValue, String> {
    let shot = call_cdp(
        webview,
        "Page.captureScreenshot",
        r#"{"format":"png","captureBeyondViewport":false}"#,
    )?;
    let shot_json: JsonValue = serde_json::from_str(&shot)
        .map_err(|e| format!("Page.captureScreenshot 回执非 JSON: {e}"))?;
    // 回执可能只到 `result`，也可能是完整响应 —— 与 `eval_script` 同一个判法：
    // 认字段不认层数，脚本自己返回一个叫 result 的对象时不会误判。
    let body = if shot_json.get("data").is_some() {
        &shot_json
    } else {
        shot_json.get("result").unwrap_or(&shot_json)
    };
    let data = body
        .get("data")
        .and_then(|v| v.as_str())
        .ok_or("Page.captureScreenshot 回执里没有 data")?;

    // 尺寸口径（T-265）：**必须报图片的真实像素**。
    //
    // 原来报 `Page.getLayoutMetrics` 的 `clientWidth`，那是 CSS 逻辑像素、还要扣掉
    // 滚动条。实测同一张图：回执说 369×956，图本身 576×1434（DPR=1.5625）。
    // 更糟的是设备仿真那边报的是 `innerWidth`，于是三处口径互不相同，
    // 用户拿同一页面截图对比，回执数字跟着有没有滚动条一起变（384 vs 369）。
    //
    // 图已经在手上，直接从 PNG 头读 IHDR 才是唯一自洽的口径 ——
    // 报的就是图本身的像素，不会和任何别的地方打架。
    // 解不出来再退回 CSS 视口（老路径），宁可数字不精确也别让截图失败。
    let (width, height) = match png_dimensions(data) {
        Some((w, h)) => (w as f64, h as f64),
        None => match call_cdp(webview, "Page.getLayoutMetrics", "{}") {
            Ok(raw) => parse_viewport_size(&raw).unwrap_or((0.0, 0.0)),
            Err(e) => {
                eprintln!("[shell][pane] getLayoutMetrics 失败（截图仍可用）: {e}");
                (0.0, 0.0)
            }
        },
    };

    Ok(json!({ "data": data, "width": width, "height": height }))
}

/// 从 base64 PNG 里读出真实像素宽高。
///
/// PNG 结构固定：8 字节签名 + 4 字节长度 + `IHDR` + 4 字节宽 + 4 字节高（大端）。
/// 只需要解码前 26 个字节的 base64（每 3 字节 → 4 个字符，26 → 36 字符），
/// 不必把几 MB 的图整份解出来。
pub(super) fn png_dimensions(base64_data: &str) -> Option<(u32, u32)> {
    use base64::Engine;
    const HEADER_B64: usize = 36;
    if base64_data.len() < HEADER_B64 {
        return None;
    }
    // 只解头部：base64 按 4 字符对齐，36 是 4 的倍数，不会解出半字节
    let head = base64::engine::general_purpose::STANDARD
        .decode(&base64_data.as_bytes()[..HEADER_B64])
        .ok()?;
    if head.len() < 24 || &head[..8] != b"\x89PNG\r\n\x1a\n" || &head[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
    let height = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

/// 从 `Page.getLayoutMetrics` 的回执里取视口宽高。
///
/// 优先 `cssVisualViewport`（有它就一定是 CSS 逻辑像素），退回
/// `cssLayoutViewport`。两个都没有就返回 `None` —— 让调用方决定怎么兜底，
/// 这里不猜一个默认值出来。
pub(super) fn parse_viewport_size(raw: &str) -> Option<(f64, f64)> {
    let parsed: JsonValue = serde_json::from_str(raw).ok()?;
    let container = parsed.get("result").unwrap_or(&parsed);
    let metrics = container
        .get("metrics")
        .unwrap_or(container);
    let viewport = ["cssVisualViewport", "cssLayoutViewport"]
        .iter()
        .find_map(|key| metrics.get(key))?;
    let width = viewport.get("clientWidth")?.as_f64()?;
    let height = viewport.get("clientHeight")?.as_f64()?;
    Some((width, height))
}

#[cfg(not(target_os = "windows"))]
pub(super) fn capture_png(_webview: &tauri::Webview) -> Result<JsonValue, String> {
    Err("pane:capture 只实现了 Windows（WebView2 CDP）".into())
}

/// `webContentsId` → pane id。
///
/// Electron 的 `webContentsId` 是主进程分配的正整数；WebView2 没有对应物，
/// shim 用 `-序号` 代替（`shim/api-shim.js` 的 `getWebContentsId`），而
/// 元素自己的 `__paneId` 就是 `wv-序号` —— 所以 `-7` ↔ `wv-7` 一一对应。
///
/// ## 为什么该靠这条约定，而不是让 shim 直接传 paneId
///
/// `browser:set-device` / `browser:clear-cache` 都在
/// `messagepack-channel-routing.ts` 的名单里，渲染层调它们时载荷已经是
/// **编码过的 MessagePack 字节**。shim 那一层看到的只是一个 `{__mpBin}`，
/// 读不出也改不了里面的字段。所以只能在「id 本身可逆」上做文章。
///
/// 负数这个选择本来就有：shim 的注释写着「负数能让人一眼看出这不是真的
/// webContents」。现在它顺带承担了可逆性。
pub fn pane_id_from_web_contents_id(raw: i64) -> Result<String, String> {
    if raw >= 0 {
        return Err(format!(
            "webContentsId 非法: {raw}（Tauri 壳只接受 shim 分配的负数 id）"
        ));
    }
    Ok(format!("wv-{}", -raw))
}

/// 从 `webContentsId` 定位面板。失败直接给出可读原因 —— 这一路没有兜底猜测，
/// 猜错只会表现成「点了没反应」。
pub(super) fn pane_from_web_contents(
    state: &AppState,
    args: &MpValue,
) -> Result<(String, tauri::Webview), String> {
    let raw = args
        .as_map()
        .and_then(|map| {
            map.iter()
                .find(|(k, _)| k.as_str() == Some("webContentsId"))
                .and_then(|(_, v)| v.as_i64())
        })
        .ok_or("缺 webContentsId")?;
    let pane_id = pane_id_from_web_contents_id(raw)?;
    let webview = state
        .panes
        .get(&pane_id)
        .ok_or_else(|| format!("pane 不存在: {pane_id}"))?;
    Ok((pane_id, webview))
}

/// `browser:set-device`：把设备仿真翻译成 CDP。
///
/// Electron 侧是 `enableDeviceEmulation` / `disableDeviceEmulation`，
/// WebView2 对应 `Emulation.setDeviceMetricsOverride` /
/// `Emulation.clearDeviceMetricsOverride`。
///
/// **失败也走 `Ok`**：渲染层 `apply-browser-device.ts:71` 判的是
/// `response?.success`，不是异常。抛出去会变成「IPC 失败」而不是
/// 「设备设置失败」，提示文案就失真了。
pub fn set_device(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let (_, webview) = match pane_from_web_contents(state, args) {
        Ok(v) => v,
        Err(e) => return Ok(crate::browser_device::failure_payload(&e)),
    };
    let mode = str_arg(args, "mode").unwrap_or_default();
    let viewport = crate::browser_device::resolve(
        &mode,
        nested_num_arg(args, "custom", "width"),
        nested_num_arg(args, "custom", "height"),
    );

    let applied = match &viewport {
        Some(v) => call_cdp(&webview, "Emulation.setDeviceMetricsOverride", &v.device_metrics_json()),
        None => call_cdp(&webview, "Emulation.clearDeviceMetricsOverride", "{}"),
    };

    match applied {
        Ok(_) => Ok(crate::browser_device::success_payload(&mode, viewport.as_ref())),
        Err(e) => Ok(crate::browser_device::failure_payload(&e)),
    }
}

/// `browser:clear-cache`：只清两级缓存，**不碰**站点数据。
///
/// 渲染层拿到 `success` 后会自己 `reloadAndWait({ ignoreCache: true })` ——
/// 清缓存不重载等于没清（页面还是内存里那一份），但重载的时机归它管。
pub fn clear_cache(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let (_, webview) = match pane_from_web_contents(state, args) {
        Ok(v) => v,
        Err(e) => return Ok(crate::browser_device::failure_payload(&e)),
    };

    match call_cdp(&webview, "Network.clearBrowserCache", "{}") {
        Ok(_) => Ok(json!({ "success": true })),
        Err(e) => Ok(crate::browser_device::failure_payload(&e)),
    }
}

/// `pane:reload-ignoring-cache`：绕过缓存重载当前文档（T-578）。
///
/// ## 为什么需要它
///
/// 渲染层 `webview.reloadIgnoringCache()` 是 S-220 定下的语义：内置浏览器「刷新」
/// 按钮、地址栏**同址再回车**、加载失败后的「重试」三处都走它。壳侧原来只有
/// `pane:reload`（wry 的 `Webview::reload()`），而它到底绕不绕缓存没有承诺。
///
/// ## 为什么是三步，而不是一句 `Page.reload{ignoreCache}`
///
/// Chromium 的 HTTP 缓存分内存层与磁盘层，`ignoreCache` 主要作用于后者。
/// 单发 `Page.reload` 时，内存里那份仍可能被直接复用 —— 这正是 S-235「清除浏览
/// 数据」那条需求踩过的坑，所以两侧口径统一：先 `setCacheDisabled` 关掉缓存
/// 决策，再 reload，再恢复。
///
/// ## 恢复失败为什么不回滚
///
/// 用户要的结果是「页面是新的」。恢复失败只意味着**后续**请求仍不带缓存，
/// 影响是性能不是正确性；为它回滚等于把已经发起的重载丢掉，让用户又看到一次
/// 「点了没反应」。所以只记日志。
pub(super) fn reload_ignoring_cache(webview: &tauri::Webview) -> Result<(), String> {
    call_cdp(webview, "Network.setCacheDisabled", r#"{"cacheDisabled":true}"#)
        .map_err(|e| format!("关缓存失败: {e}"))?;

    let reloaded = call_cdp(webview, "Page.reload", r#"{"ignoreCache":true}"#);

    // 无论 reload 成没成，都要把缓存开关恢复 —— 否则这个 pane 之后所有请求
    // 都绕过缓存，用户会在下一次导航里觉得「怎么突然变慢了」。
    if let Err(e) = call_cdp(webview, "Network.setCacheDisabled", r#"{"cacheDisabled":false}"#) {
        eprintln!("[shell][pane] 恢复缓存开关失败（不影响本次重载）: {e}");
    }

    reloaded.map_err(|e| format!("Page.reload 失败: {e}"))?;
    Ok(())
}


/// `browser:clear-cookies`：清这个面板的全部 cookie。
///
/// 与 `clear_cache` 是**两条独立的 CDP 命令**（`Network.clearBrowserCookies`），
/// 缓存清了 cookie 还在、cookie 清了缓存还在，渲染层两个按钮也是分开的。
///
/// 用 `Network.clearBrowserCookies` 而不是 `Storage.clearDataForOrigin`：
/// 后者要逐个 origin 发、还得先知道页面去过哪些站点；前者一次清空整个 profile
/// 的 cookie 罐，语义正好对得上「清除 Cookie」按钮。
///
/// 不碰 localStorage / IndexedDB —— 渲染层文案是「清除 Cookie」，
/// 顺手清掉站点数据会让用户丢登录态之外的东西。
pub fn clear_cookies(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let (_, webview) = match pane_from_web_contents(state, args) {
        Ok(v) => v,
        Err(e) => return Ok(crate::browser_device::failure_payload(&e)),
    };

    match call_cdp(&webview, "Network.clearBrowserCookies", "{}") {
        Ok(_) => Ok(json!({ "success": true })),
        Err(e) => Ok(crate::browser_device::failure_payload(&e)),
    }
}

/// `pane:set-user-agent`：改这个面板的 UA。
///
/// Electron 侧 `webview.setUserAgent()` 直接改 guest 的 UA；WebView2 对应
/// `ICoreWebView2Settings::SetUserAgent`，作用域就是这一个 WebView，语义一致。
///
/// 必须和 `Emulation.setDeviceMetricsOverride` 配套用：只改视口不改 UA，
/// 站点会「按手机宽度渲染桌面版」，看起来像排版坏了。
///
/// ## 为什么光 `SetUserAgent` 不够（T-265 / BUG-A）
///
/// `ICoreWebView2Settings::SetUserAgent` **只改 `navigator.userAgent` 那个字符串**，
/// 不碰 User-Agent Client Hints。于是出现实测的那种自相矛盾：
///
/// ```
/// navigator.userAgent          → ... Chrome/145.0.0.0 Safari/537.36   （改过的）
/// navigator.userAgentData.brands → Microsoft Edge                      （没改，还是宿主的）
/// 服务端 Sec-CH-UA             → "Microsoft Edge";v="145"              （没改）
/// ```
///
/// 站点两边一对比就判定「这个客户端在伪装」，比不改还糟。
///
/// `Emulation.setUserAgentOverride` 是**唯一**能同时覆盖字符串和 hints 的接口：
/// 它支持 `userAgentMetadata`，把 `brands` / `fullVersionList` / `platform` 一起换掉。
/// 所以改成两条：先 `SetUserAgent`（保证 `Settings` 层面的真值也一致，
/// 新导航用它），再 CDP override（保证 hints 与当前文档一致）。
///
/// 传空 UA 表示「恢复宿主原生身份」：这时**两条都要撤**，
/// `Emulation.setUserAgentOverride {"userAgent": ""}` 就是官方的复位写法。
pub fn set_user_agent(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    let id = id_of(args)?;
    let ua = str_arg(args, "userAgent").unwrap_or_default();
    with_pane(state, args, |wv| {
        apply_user_agent(wv, &ua)?;
        Ok(json!({ "id": id, "userAgent": ua }))
    })
}

/// `set_user_agent` 的实际动作，抽出来给 `pane:create` 复用（T-270）。
///
/// 建窗时要**在首次真实导航之前**装好身份，否则冷启动那条导航已经带着
/// 宿主原生 hints 发出去了，事后再 override 只影响后续导航。
pub(super) fn apply_user_agent(wv: &tauri::Webview, ua: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // `call_core` 的闭包要求 `'static`，UA 得搬进去一份。
        let ua_for_core = ua.to_string();
        call_core(wv, move |core| unsafe {
            // `put_UserAgent` 不在 `ICoreWebView2Settings` 上，是
            // `ICoreWebView2Settings2` 加的。`Settings()` 给的是 1 代接口，
            // 必须 cast —— 直接调会 E0599「no method named put_UserAgent」。
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2;
            use windows::core::Interface;

            let settings = core
                .Settings()
                .map_err(|e| format!("CoreWebView2::Settings: {e}"))?
                .cast::<ICoreWebView2Settings2>()
                .map_err(|e| format!("Settings2 cast: {e}（WebView2 运行时过旧？）"))?;
            settings
                .SetUserAgent(&windows::core::HSTRING::from(ua_for_core.as_str()))
                .map_err(|e| format!("SetUserAgent: {e}"))
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (wv, ua);
        return Err("pane:set-user-agent 只实现了 Windows".to_string());
    }

    // 第二刀：让 client hints 跟字符串一起走（见 `set_user_agent` 的 BUG-A）。
    // 空 UA ⇒ 复位到宿主原生身份，hints 也一并复原。
    let override_params = if ua.is_empty() {
        json!({ "userAgent": "" }).to_string()
    } else {
        let metadata = user_agent_metadata(ua);
        json!({ "userAgent": ua, "userAgentMetadata": metadata }).to_string()
    };
    call_cdp(wv, "Emulation.setUserAgentOverride", &override_params)?;

    Ok(())
}

/// 非 Chromium 内核用的「不发 UA-CH」元数据。
///
/// 为什么不是空对象：`Emulation.setUserAgentOverride` 的 `userAgentMetadata`
/// 各字段是 CDP 的必填项，缺了整条调用会被拒 —— 那时 UA 字符串和 hints
/// 又回到撕裂状态，比不改更糟。给一份**全空**的：`Sec-CH-UA` 为空、
/// `navigator.userAgentData.brands` 为空，没有一个字是假的。
///
/// 真 Safari / Firefox 根本不发 UA-CH，全空是对「不发」最接近的表达；
/// 原来报 `Chromium 16 + Google Chrome 16` 才是自曝伪装（T-270 / BUG-A2）。
fn empty_user_agent_metadata() -> JsonValue {
    json!({
        "brands": [],
        "fullVersionList": [],
        "fullVersion": "",
        "platform": "",
        "platformVersion": "",
        "architecture": "",
        "model": "",
        "mobile": false,
        "bitness": "",
        "wow64": false
    })
}

/// 由一条 UA 字符串推出配套的 client hints 元数据。
///
/// 只覆盖「能判定的」维度，判不出来的**宁可留空**也不瞎猜 ——
/// 猜错同样是自相矛盾，正是 BUG-A 要消灭的东西。
///
/// - `brands` 优先看 UA 里的品牌 token：`Edg/` ⇒ Microsoft Edge，否则按 Chromium 报。
/// - `platform` 看平台段关键字。
/// - `mobile` 看有没有 `Mobile` token（iPad 的 `Macintosh` 段算桌面，与 Safari 一致）。
///
/// 版本统一取 UA 里的 `Chrome/<ver>`：即使报 Edge，Chromium 内核版本也是同一串。
///
/// ## 非 Chromium 内核一律报「无 hints」（T-270 / BUG-A2）
///
/// 原来的判据只挡了 Firefox，于是 iOS Safari 的 UA
/// （`Version/16.6 Mobile/15E148 Safari/604.1`，**没有** `Chrome/`）掉进 else
/// 分支，被报成 `Chromium 16 + Google Chrome 16`：
///
/// | 维度 | 真 Safari | 改之前我们送的 |
/// |---|---|---|
/// | UA-CH | **完全不发** | Chrome 16 / Chromium 16（版本还从 `16.6` 截成了 `16`） |
///
/// 判据改成「UA 里有没有 `Chrome/` 或 `Chromium/`」，没有就交
/// [`empty_user_agent_metadata`]。这条同时覆盖 Firefox、Safari、以及任何
/// 我们没见过的非 Chromium 客户端。
pub(super) fn user_agent_metadata(ua: &str) -> JsonValue {
    if !ua.contains("Chrome/") && !ua.contains("Chromium/") {
        return empty_user_agent_metadata();
    }

    let version = regex_ver(ua, "Chrome/").unwrap_or_else(|| "0.0.0.0".to_string());
    let major = version.split('.').next().unwrap_or("0");

    // 品牌顺序 Chrome 也是这么报的：先 Chromium 再自家
    let brands = if ua.contains("Edg/") {
        json!([
            { "brand": "Not_A Brand", "version": "99" },
            { "brand": "Chromium", "version": major },
            { "brand": "Microsoft Edge", "version": major }
        ])
    } else {
        json!([
            { "brand": "Not_A Brand", "version": "99" },
            { "brand": "Chromium", "version": major },
            { "brand": "Google Chrome", "version": major }
        ])
    };

    let platform = if ua.contains("iPhone") || ua.contains("iPad") || ua.contains("Android") {
        if ua.contains("Android") { "Android" } else { "iOS" }
    } else if ua.contains("Mac OS X") {
        "macOS"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        "Windows"
    };

    // 移动端只有 Android 报 ARM；iOS 用的是自己的 WebKit，Chromium 系正常不会走到
    json!({
        "brands": brands,
        "fullVersionList": brands,
        "fullVersion": version,
        "platform": platform,
        "platformVersion": "",
        "architecture": if ua.contains("Android") { "arm" } else { "x86" },
        "model": "",
        "mobile": ua.contains("Mobile") || ua.contains("iPhone"),
        "bitness": if ua.contains("Android") { "" } else { "64" },
        "wow64": false
    })
}

/// 从 UA 里抠 `<prefix><数字.数字...>` 的版本串。
fn regex_ver(ua: &str, prefix: &str) -> Option<String> {
    let start = ua.find(prefix)? + prefix.len();
    let rest = &ua[start..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(rest.len());
    let ver = &rest[..end];
    if ver.is_empty() { None } else { Some(ver.to_string()) }
}
