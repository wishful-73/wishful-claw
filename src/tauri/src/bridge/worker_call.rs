//! worker 调用入口与结果归一（T-239 从 `bridge.rs` 拆出）。
//!
//! ## 为什么 `web:fetch` 要在这里解开
//!
//! worker 有时返回**字符串化的 JSON**（历史原因，见 `web-fetch-handlers.ts:26`），
//! 有时返回真正的对象。渲染层读的是对象，所以统一：字符串能 parse 就 parse，
//! parse 不了当成 `{error: <原文>}` —— 与 Electron 的 `normalizeNativeResult` 一致。
//!
//! 失败也走 `{error}` 而不抛给渲染层：调用方（浏览器搜索工具）靠 `result.error`
//! 判断，抛异常会让它整条搜索挂掉。

use std::sync::Arc;
use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::worker::Worker;

use super::value::{json_to_mp, map_str, mp_to_json};

// ───────────────────────── worker 转发 ─────────────────────────

/// `web:fetch` 的结果归一化。
///
/// worker 有时返回**字符串化的 JSON**（历史原因，见 `web-fetch-handlers.ts:26`），
/// 有时返回真正的对象。渲染层读的是对象，所以这里统一：字符串能 parse 就 parse，
/// parse 不了当成 `{error: <原文>}` —— 与 Electron 的 `normalizeNativeResult` 一致。
///
/// 失败（worker 报错）也走 `{error}`，而不是抛给渲染层：
/// 调用方（浏览器搜索工具）靠 `result.error` 判断，抛异常会让它整条搜索挂掉。
pub(super) fn normalize_web_fetch(result: Result<MpValue, String>) -> JsonValue {
    match result {
        Ok(value) => {
            let json_value = mp_to_json(&value);
            match json_value {
                JsonValue::String(text) => {
                    serde_json::from_str(&text).unwrap_or_else(|_| json!({ "error": text }))
                }
                other => other,
            }
        }
        Err(err) => json!({ "error": err }),
    }
}

/// `web:fetch-rendered` 的实现（T-096）。永远返回 `{ content }` 或 `{ error }`，
/// 形状对齐旧实现 `fetchRenderedPage`（`web-fetch-handlers.ts:96-108`）—— 调用方
/// `search.ts:25-33` 只认这两个字段。
///
/// ## 为什么不起一个隐藏 webview
///
/// 2026-11-06 实测：两家 `rendered` 引擎的搜索结果页**都是服务端直出**。
/// 用 Chrome UA + `Accept-Language: zh-CN` 直接取 HTML，百度有 98 个 `c-container`、
/// 有 20 个 `class="result`，GitHub 21 个结果块，两家都没有验证页 / 挑战页。
/// 而 worker 的 `web/fetch` 出网时本来就是「桌面 Chrome UA + zh-CN」
/// （`search.ts:35-37` 的注释也是按这个写的），拿到的就是同一份 DOM。
///
/// 反过来，起 webview 要把 JS 结果拿回来，只能走 WebView2 的
/// `ExecuteScriptAsync` 回调 —— 为一条「跑不跑 JS 结果都一样」的通道，
/// 换一份 COM 手柄 + 线程编组 + 一个常驻 guest 进程，代价远超收益
/// （内存那条主线也不答应多挂常驻 webview）。所以这里转 worker。
///
/// ## 已知差异
///
/// **不执行页面 JS。** 哪天真出现「纯 JS 才出内容」的引擎，这条要重做；
/// 别在别的模块偷偷假设它跑过 JS。
pub(super) async fn fetch_rendered(worker: &Arc<Worker>, args: &MpValue) -> JsonValue {
    let url = map_str(args, "url").unwrap_or_default();
    // 旧实现在这里拒绝 `file://` / `javascript:` / 自定义 scheme
    // （`web-fetch-handlers.ts:42-52`）。壳必须同样拒绝 —— 这条 URL 会被直接取出网。
    if !is_renderable_http_url(&url) {
        return json!({ "error": "Only http(s) URLs can be fetched" });
    }
    let payload = json!({ "url": url.trim(), "format": "html" });
    let fetched = normalize_web_fetch(call_worker_mp(worker, "web/fetch", json_to_mp(&payload)).await);
    if let Some(err) = fetched.get("error").and_then(|v| v.as_str()) {
        return json!({ "error": err });
    }
    // worker 回 `{ results: [{ content }] }`，这里摊平成 `{ content }`。
    let Some(first) = fetched
        .get("results")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
    else {
        return json!({ "error": "worker 未返回结果" });
    };
    if let Some(err) = first.get("error").and_then(|v| v.as_str()) {
        return json!({ "error": err });
    }
    match first.get("content").and_then(|v| v.as_str()) {
        Some(html) => json!({ "content": html }),
        None => json!({ "error": "worker 未返回 content" }),
    }
}

/// 只放行 http/https，且必须带主机名。与旧实现 `isRenderableHttpUrl` 等价
/// （`web-fetch-handlers.ts:44-52`，那个版本用 `new URL()` 解析，这里不引 url crate）。
pub(crate) fn is_renderable_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.split_whitespace().count() != 1 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = match lower.strip_prefix("https://") {
        Some(rest) => rest,
        None => match lower.strip_prefix("http://") {
            Some(rest) => rest,
            None => return false,
        },
    };
    // 至少要有个主机名字符，`http://` 这种不算。
    rest.chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
}

pub(super) fn guess_worker_method(channel: &str) -> String {    let base = channel.strip_suffix(":msgpack").unwrap_or(channel);
    let parts: Vec<&str> = base.split(':').collect();

    match parts.as_slice() {
        // db:实体:动作[:更多] → db/实体-动作-…
        ["db", rest @ ..] if rest.len() >= 2 => {
            let (last, head) = rest.split_last().expect("非空");
            let mut joined = head.join("-");
            joined.push('-');
            joined.push_str(last);
            format!("db/{joined}")
        }
        // 域:动作 → 域/动作
        [domain, rest @ ..] if !rest.is_empty() => format!("{}/{}", domain, rest.join("-")),
        [single] => (*single).to_string(),
        _ => base.replace(':', "/"),
    }
}

pub(super) async fn call_worker(worker: &Worker, method: &str, params: JsonValue) -> Result<MpValue, String> {
    call_worker_mp(worker, method, json_to_mp(&params)).await
}

/// 给其他模块（`git.rs`）用的 worker 调用入口。
///
/// 为什么要开这个口子：`git.rs` 需要在调用前后**加工**结果（拼 `okMutation`
/// 形状、裁剪字段），不能走 `THIN_FORWARDERS` 那种「原样透传」。
/// 直接把 `call_worker_mp` 暴露出去比在每个模块里各写一份 `Worker::request`
/// 更安全 —— 参数编码/错误包装只有一处。
pub(crate) async fn call_worker_public(
    worker: &Worker,
    method: &str,
    params: MpValue,
) -> Result<MpValue, String> {
    call_worker_mp(worker, method, params).await
}

pub(super) async fn call_worker_mp(worker: &Worker, method: &str, params: MpValue) -> Result<MpValue, String> {
    call_worker_mp_with_timeout(worker, method, params, None).await
}

/// `call_worker_mp` 的带超时版本（`None` = worker 的 `DEFAULT_TIMEOUT`）。
/// `dispatch.rs` 等既有调用点保持 3 参不变，走上面的薄包装。
pub(super) async fn call_worker_mp_with_timeout(
    worker: &Worker,
    method: &str,
    params: MpValue,
    timeout: Option<Duration>,
) -> Result<MpValue, String> {
    let params = match params {
        MpValue::Map(_) => params,
        // worker 侧按对象取参数，标量统一兜一层
        other => MpValue::Map(vec![(MpValue::from("value"), other)]),
    };
    worker.request(method, params, timeout).await
}
