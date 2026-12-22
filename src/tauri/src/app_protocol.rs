//! `wishful://` 应用协议（T-655 刀 1）：主窗口与其它窗口统一加载
//! `wishful://localhost/<entry>.html`（Windows 页面 origin `http://wishful.localhost`）。
//!
//! 按 pathname 分流：**前端资产**壳自己出（dev 走 `get_for_scheme` 磁盘读
//! `dist-renderer`；正式包先查 `iter()` 键集合再 `get_for_scheme`），**其余**转发
//! sidecar `extension-js/http`（20s 等待；`unavailable` 对 GET/HEAD 短重试）。
//! 页面请求超时只停止等待，不取消 sidecar 启动：启动在独立任务里继续完成并回填槽。
//!
//! 硬约束：D3 `tauri.conf.json` 保留 `devUrl` + `frontendDist`（dev 的 `get_for_scheme`
//! 磁盘回退分支条件就是这两项都在，删了症状是「dev 页面 404」）；D7 dev/正式判据**只用**
//! `tauri::is_dev()`（与 `get_for_scheme` 的 `#[cfg(dev)]` 同口径），不要用
//! `AppState.is_dev` / `resolve_is_dev()`（release+env 时对不上 → 把已内嵌资产的壳当 dev，白屏）。

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine;
use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::Manager;

/// 自定义 scheme 名（`wishful://localhost/<entry>`）。
pub const SCHEME: &str = "wishful";
/// 非资产路径转发给 sidecar 的方法名（注册在 sidecar，不是 C# worker）。
const SIDECAR_METHOD: &str = "extension-js/http";
/// 页面请求等待上限：20s（覆盖 sidecar 握手最长 15s 的冷启动窗口）。
/// 超时只停「等」，不取消 sidecar 启动本身（见 `runtime_extension_js_tool`）。
const SIDECAR_PAGE_TIMEOUT: Duration = Duration::from_secs(20);
/// `unavailable` 时 GET/HEAD 的重试次数与间隔（重试 3 次 × 200ms 再 503）。
const UNAVAILABLE_RETRIES: usize = 3;
const UNAVAILABLE_RETRY_DELAY: Duration = Duration::from_millis(200);
/// 透传 sidecar 响应头时滤掉的（长度自己算；这些会打乱 WebView2 解码/连接语义）。
const FILTERED_REPLY_HEADERS: [&str; 4] =
    ["content-length", "content-encoding", "connection", "transfer-encoding"];

/// 内嵌资产键集合（正式包 `iter()` 只收这一次；键形如 `/index.html`）。
static EMBEDDED_KEYS: OnceLock<HashSet<String>> = OnceLock::new();

/// 应用窗口页面 URL 助手：`wishful://localhost/<entry>`。
pub fn page_url(entry: &str) -> tauri::WebviewUrl {
    let raw = format!("{SCHEME}://localhost/{}", entry.trim_start_matches('/'));
    let url = tauri::Url::parse(&raw).expect("wishful 页面 URL 必须合法");
    tauri::WebviewUrl::CustomProtocol(url)
}

/// builder 阶段注册的协议入口（`register_asynchronous_uri_scheme_protocol`）。
/// handler 在 builder 阶段注册、不等 sidecar：spawn 里等完结果再 `respond`（`FnOnce`）。
pub fn handle(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let response = respond(&app, request).await;
        responder.respond(response);
    });
}

async fn respond(app: &tauri::AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path().to_string();
    if let Some(asset) = resolve_asset(app, &path) {
        return asset_response(asset, request.method() == Method::HEAD);
    }
    // T-669：转发 sidecar 前的来源边界（对齐上游 `web-document.ts:86`）：
    // 带 `Origin` 且不是我方页面的，直接 403，不转发。
    let origin = request.headers().get(header::ORIGIN).map(|value| value.as_bytes());
    if !origin_allowed(origin) {
        return text_response(StatusCode::FORBIDDEN, "origin not allowed");
    }
    forward_to_sidecar(app, &request).await
}

/// T-669：这个 `Origin` 请求头值能不能过壳的转发边界。
///
/// - 缺省（`None`）：放行 —— 同源导航 / `<img>` / 无浏览上下文的请求不带 Origin，
///   上游同样是 `origin !== null` 才拦；
/// - 有值：只认我方页面 `http(s)://wishful.localhost`（去首尾空白、忽略大小写），
///   其余一律拒（包括沙箱 iframe 的 `null`、外部网页、后缀域）；
/// - 非 UTF-8 的值：拒。
pub(crate) fn origin_allowed(origin: Option<&[u8]>) -> bool {
    match origin {
        None => true,
        Some(bytes) => std::str::from_utf8(bytes)
            .map(|text| {
                matches!(
                    text.trim().to_ascii_lowercase().as_str(),
                    "http://wishful.localhost" | "https://wishful.localhost"
                )
            })
            .unwrap_or(false),
    }
}

/// T-670：IPC 发件人来源校验（对齐上游 `assertDesktopSender`）。
///
/// 与 [`origin_allowed`] 的差别：**缺 `Origin` 也拒** —— `bridge_invoke` 的每次调用
/// 都必须能证明自己来自我方页面；拿不出这个头的调用（沙箱 iframe 的 `null`、无头
/// `__TAURI_INTERNALS__.invoke`）一律不放行。
///
/// 能走到这里的前提：Tauri 2 的 IPC 走 custom-protocol 时由浏览器强制附带 `Origin`
/// （`ipc/protocol.rs:487-495` 的 `parse_invoke_request` 甚至把缺 `Origin` 视为非法请求）。
/// postMessage 回退路径的 `headers` 由页面自填 —— 缺失即拒，等于该回退路径不再获得桥能力。
pub(crate) fn sender_allowed(origin: Option<&[u8]>) -> bool {
    match origin {
        None => false,
        Some(bytes) => origin_allowed(Some(bytes)),
    }
}

/// 启动自检（`main.rs` setup 调用）：缺前端产物时记 error，不静默白屏。
pub fn check_startup_assets(app: &tauri::AppHandle) {
    if tauri::is_dev() {
        let missing = app
            .asset_resolver()
            .get_for_scheme("index.html".to_string(), false)
            .is_none();
        if missing {
            crate::log::log_from("app_protocol", "错误：dev 前端产物缺失：先跑 build-frontend-tauri");
        }
    } else if embedded_keys(app).is_empty() {
        crate::log::log_from(
            "app_protocol",
            "错误：内嵌前端资产键集合为空（检查 frontendDist / custom-protocol 构建）",
        );
    }
}

/// 资产路径归一化，与 tauri `AppManager::get_asset`（manager/mod.rs:375-389）逐字一致：
/// 末尾 `/` 只 pop 一个 → percent_decode（lossy，与 `get_for_scheme` 内部一致）→
/// 空则 `index.html` → 剥一个前导 `/`。
///
/// 额外安全约束（防 dev 磁盘穿目录与 UNC / 设备命名空间）：
/// - 拒绝任何反斜杠（Windows 下它是分隔符，能造出 `Prefix`）；
/// - 只认 `Component::Normal` 段（拒 `ParentDir` / `CurDir` / `RootDir` / `Prefix`）；
/// - 拒绝空段、冒号、段尾带 `.` 或空格的段（Win32 会裁掉段尾点/空格）。
pub(crate) fn normalize_asset_path(mut path: String) -> Option<String> {
    if path.ends_with('/') {
        path.pop();
    }
    let decoded = percent_encoding::percent_decode_str(&path).decode_utf8_lossy().into_owned();
    let stripped = if decoded.is_empty() {
        "index.html".to_string()
    } else {
        decoded.strip_prefix('/').unwrap_or(&decoded).to_string()
    };
    if stripped.contains('\\') {
        return None;
    }
    let all_normal = std::path::Path::new(&stripped)
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)));
    if !all_normal {
        return None;
    }
    let unsafe_segment = stripped.split('/').any(|segment| {
        segment.is_empty()
            || segment.contains(':')
            || segment.ends_with('.')
            || segment.ends_with(' ')
    });
    (!unsafe_segment).then_some(stripped)
}

/// 正式包内嵌键集合（只读一次；dev 的 `iter()` 恒为空表，绝不拿它当 dev 判据）。
fn embedded_keys(app: &tauri::AppHandle) -> &'static HashSet<String> {
    EMBEDDED_KEYS.get_or_init(|| {
        app.asset_resolver().iter().map(|(key, _)| key.into_owned()).collect()
    })
}

/// 内嵌键集合判定：`iter()` 的键带前导 `/`（`/index.html`、`/assets/x.js`）。
pub(crate) fn has_embedded_asset(keys: &HashSet<String>, normalized: &str) -> bool {
    keys.contains(&format!("/{normalized}"))
}

fn resolve_asset(app: &tauri::AppHandle, path: &str) -> Option<tauri::Asset> {
    let normalized = normalize_asset_path(path.to_string())?;
    let resolver = app.asset_resolver();
    if tauri::is_dev() {
        // dev：get_for_scheme 的 #[cfg(dev)] 分支直接读 frontendDist 磁盘（精确路径、无回退）。
        resolver.get_for_scheme(normalized, false)
    } else {
        // 正式包：先精确命中键集合，防 get_asset 的 `{path}.html` / `{path}/index.html`
        // 回退把未知路径 200 成 HTML。
        if !has_embedded_asset(embedded_keys(app), &normalized) {
            return None;
        }
        resolver.get_for_scheme(normalized, false)
    }
}

fn asset_response(asset: tauri::Asset, head: bool) -> Response<Vec<u8>> {
    let len = asset.bytes.len();
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, asset.mime_type)
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONTENT_LENGTH, len);
    if let Some(csp) = asset.csp_header {
        builder = builder.header("content-security-policy", csp);
    }
    let body = if head { Vec::new() } else { asset.bytes };
    builder
        .body(body)
        .unwrap_or_else(|_| text_response(StatusCode::INTERNAL_SERVER_ERROR, "asset response invalid"))
}

// ───────────────────────── sidecar 转发 ─────────────────────────

async fn forward_to_sidecar(app: &tauri::AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(state) = app.try_state::<crate::bridge::AppState>() else {
        return text_response(StatusCode::SERVICE_UNAVAILABLE, "AppState 未就绪");
    };
    let worker = std::sync::Arc::clone(&state.worker);
    let sidecar = std::sync::Arc::clone(&state.sidecar);
    let params = build_sidecar_params(request);
    let retryable = matches!(request.method().as_str(), "GET" | "HEAD");
    let mut retries = 0usize;
    loop {
        // `extension-js/http` 注册在 sidecar（不是 C# worker）；`ensure` 的启动在独立
        // tokio 任务里推进，请求超时 drop 本 future 不会打断启动（见 extension_js.rs）。
        let call = crate::channel::runtime_extension_js_tool(&sidecar, &worker, SIDECAR_METHOD, &params);
        let result = match tokio::time::timeout(SIDECAR_PAGE_TIMEOUT, call).await {
            Ok(inner) => inner,
            Err(_) => Err(format!("{SIDECAR_METHOD} 超时")),
        };
        let outcome = classify_sidecar_result(result);
        // `unavailable`（含 sidecar 起不来 / invoke 失败）→ GET/HEAD 短重试；
        // 调用 Err / 超时落 `CallFailed`（503）且不再重试。
        if retryable && outcome.is_unavailable() && retries < UNAVAILABLE_RETRIES {
            retries += 1;
            tokio::time::sleep(UNAVAILABLE_RETRY_DELAY).await;
            continue;
        }
        return outcome.into_response();
    }
}

/// 拼 sidecar 入参：`url`（path_and_query 原文，含 query；键名必须是 `url`，
/// 见 `extension-js-handlers.ts:398`）、`method`、`headers`（扁平字符串 map）、
/// 非 GET/HEAD 且有体时的 `body`。
fn build_sidecar_params(request: &Request<Vec<u8>>) -> MpValue {
    let method = request.method().as_str();
    let url = request
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| request.uri().path());
    let headers = request
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            value.to_str().ok().map(|text| (MpValue::from(name.as_str()), MpValue::from(text)))
        })
        .collect::<Vec<_>>();
    let mut entries = vec![
        (MpValue::from("url"), MpValue::from(url)),
        (MpValue::from("method"), MpValue::from(method)),
        (MpValue::from("headers"), MpValue::Map(headers)),
    ];
    if method != "GET" && method != "HEAD" && !request.body().is_empty() {
        let body = String::from_utf8_lossy(request.body()).into_owned();
        entries.push((MpValue::from("body"), MpValue::from(body.as_str())));
    }
    MpValue::Map(entries)
}

/// sidecar 返回值的结局（判定顺序写死，**不看 `success`**：插件自己的 4xx 是
/// `success:false` 且带 `status`）。
enum SidecarOutcome {
    /// `unavailable:true` → 503（GET/HEAD 调用方先重试）。
    Unavailable(String),
    NotFound,
    /// 有 `status` → 该状态码 + body/headers。
    Reply {
        status: StatusCode,
        body: Vec<u8>,
        headers: Vec<(String, String)>,
    },
    /// 契约外（`{success:false,error}` / 缺 `url`）→ 502；调用 Err/超时 → 503。
    BadGateway(String),
    CallFailed(String),
}

impl SidecarOutcome {
    fn is_unavailable(&self) -> bool {
        matches!(self, SidecarOutcome::Unavailable(_))
    }

    fn into_response(self) -> Response<Vec<u8>> {
        match self {
            SidecarOutcome::Unavailable(err) => {
                text_response(StatusCode::SERVICE_UNAVAILABLE, non_empty(&err, "sidecar 未就绪"))
            }
            SidecarOutcome::NotFound => text_response(StatusCode::NOT_FOUND, "not found"),
            SidecarOutcome::BadGateway(err) => {
                text_response(StatusCode::BAD_GATEWAY, non_empty(&err, "sidecar 响应不符合契约"))
            }
            SidecarOutcome::CallFailed(err) => {
                text_response(StatusCode::SERVICE_UNAVAILABLE, non_empty(&err, "sidecar 调用失败"))
            }
            SidecarOutcome::Reply { status, body, headers } => reply_response(status, body, headers),
        }
    }
}

fn non_empty<'a>(message: &'a str, fallback: &'a str) -> &'a str {
    if message.is_empty() { fallback } else { message }
}

fn classify_sidecar_result(result: Result<JsonValue, String>) -> SidecarOutcome {
    let json = match result {
        Ok(value) => value,
        Err(err) => return SidecarOutcome::CallFailed(err),
    };
    let error_text = json.get("error").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if json.get("unavailable").and_then(|v| v.as_bool()) == Some(true) {
        return SidecarOutcome::Unavailable(error_text);
    }
    if json.get("notFound").and_then(|v| v.as_bool()) == Some(true) {
        return SidecarOutcome::NotFound;
    }
    if let Some(status_value) = json.get("status") {
        return classify_status_reply(&json, status_value);
    }
    SidecarOutcome::BadGateway(error_text)
}

fn classify_status_reply(json: &JsonValue, status_value: &JsonValue) -> SidecarOutcome {
    let status = status_value
        .as_u64()
        .and_then(|code| u16::try_from(code).ok())
        .and_then(|code| StatusCode::from_u16(code).ok());
    let Some(status) = status else {
        return SidecarOutcome::BadGateway(format!("sidecar status 非法: {status_value}"));
    };
    let body = match decode_sidecar_body(json) {
        Ok(body) => body,
        Err(err) => return SidecarOutcome::BadGateway(err),
    };
    SidecarOutcome::Reply {
        status,
        body,
        headers: collect_reply_headers(json),
    }
}

fn decode_sidecar_body(json: &JsonValue) -> Result<Vec<u8>, String> {
    if let Some(encoded) = json.get("bodyBase64").and_then(|v| v.as_str()) {
        return base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|e| format!("bodyBase64 解码失败: {e}"));
    }
    Ok(json.get("body").and_then(|v| v.as_str()).unwrap_or("").as_bytes().to_vec())
}

fn collect_reply_headers(json: &JsonValue) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut has_cache_control = false;
    if let Some(map) = json.get("headers").and_then(|v| v.as_object()) {
        for (name, value) in map {
            let lower = name.to_ascii_lowercase();
            if FILTERED_REPLY_HEADERS.contains(&lower.as_str()) {
                continue;
            }
            let Some(text) = value.as_str() else { continue };
            if lower == "cache-control" {
                has_cache_control = true;
            }
            out.push((name.clone(), text.to_string()));
        }
    }
    if !has_cache_control {
        out.push(("cache-control".to_string(), "no-store".to_string()));
    }
    out
}

fn reply_response(
    status: StatusCode,
    body: Vec<u8>,
    headers: Vec<(String, String)>,
) -> Response<Vec<u8>> {
    let len = body.len();
    let mut builder = Response::builder().status(status).header(header::CONTENT_LENGTH, len);
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| text_response(StatusCode::BAD_GATEWAY, "sidecar 响应头非法"))
}

fn text_response(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_LENGTH, message.len())
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests;
