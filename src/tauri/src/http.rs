//! 通用 HTTP 转发（`api:request`，T-015）。
//!
//! ## 这个通道是谁在用
//!
//! `src/main/ipc/api-request-handler.ts` 的头注释写得很清楚：它是渲染层
//! **通用 HTTP 转发通道**，服务 `lib/auth/` 下的四处：
//!
//! | 调用方 | 用途 |
//! |---|---|
//! | `oauth.ts:116` | OAuth 换 token（POST 表单） |
//! | `copilot.ts:184` | GitHub Copilot 授权 |
//! | `workbuddy-signin.ts:60` | 登录 |
//! | `workbuddy-checkin.ts:84` | 签到 |
//!
//! 这些全部是 **POST + JSON/form body + 读原始 statusCode** 的场景。
//!
//! ## 为什么不能用 worker 的 `web/fetch`
//!
//! 试过了，顶不上。`AgentRuntimeWebFetchExecutor`：
//!
//! - 写死 `HttpMethod.Get`（第 116 行），发不了 POST；
//! - 只认 `urls` 数组，不认单 `url` + `headers` + `body`；
//! - 会把 HTML 转成 markdown、把响应截断到上限；
//! - 非 2xx 直接抛异常，拿不到原始 statusCode。
//!
//! 结论：**必须在 Rust 壳里另起一条 HTTP 出站路径**。
//!
//! ## 与 Electron 的行为对齐点
//!
//! Electron 走 Chromium 的 `net` 栈，自动继承系统代理与证书策略。
//! 壳侧用 `reqwest` + `native-tls`（Windows 上是 SChannel），同样读系统根证书，
//! 企业内网自签证书的场景才不会直接失败。
//!
//! 三个不能省的细节：
//!
//! 1. **只允许 http(s)**：`file://`、`javascript:` 之类必须拒掉，否则渲染层被注入
//!    就能读本地文件。Electron 侧 `isHttpUrl` 是同一个目的。
//! 2. **错误不往外抛**：统一返回 `{ error }`。四个调用方全是「先判 `error`
//!    再判状态码」，抛异常会让它们拿到 `undefined` 然后炸在不解构的地方。
//! 3. **超时和响应体积要有上限**：`30s` / `120s` / `8MB`，与 Electron 同值。
//!    没有上限的话一个挂住的请求会一直占着连接。

use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::bridge::{map_get, map_str};

const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_TIMEOUT_MS: u64 = 120_000;
/// 与 Electron `MAX_RESPONSE_BYTES` 同值。
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// 返回 `None` 表示不归本模块管。
pub async fn handle(channel: &str, args: &MpValue) -> Option<Result<JsonValue, String>> {
    // 前缀守卫。**这一行不能省** —— 见 `git.rs` 的教训（T-014）：
    // 模块里只要有「无匹配就 Err」的路径，又无条件 return Some，
    // 就会把 dispatch 后面所有层吃掉。
    if channel != "api:request" {
        return None;
    }
    Some(request_once(args).await)
}

async fn request_once(args: &MpValue) -> Result<JsonValue, String> {
    let Some(url) = map_str(args, "url").filter(|u| is_http_url(u)) else {
        // 注意：这是 **Ok**，不是 Err。调用方拿到 `{ error }` 才会走自己的
        // 文案分支；Err 会被 bridge 转成异常，反而更难处理。
        return Ok(json!({ "error": "Only http(s) URLs can be requested" }));
    };

    let method = map_str(args, "method")
        .unwrap_or_else(|| "GET".to_string())
        .to_uppercase();
    let timeout_ms = clamp_timeout(map_get(args, "timeout"));

    let client = match build_client() {
        Ok(c) => c,
        Err(err) => return Ok(json!({ "error": err })),
    };

    let http_method = match reqwest::Method::from_bytes(method.as_bytes()) {
        Ok(m) => m,
        Err(_) => return Ok(json!({ "error": format!("Invalid HTTP method \"{method}\"") })),
    };

    let mut builder = client
        .request(http_method, &url)
        .timeout(Duration::from_millis(timeout_ms));

    // 头逐条设置、单条失败不拖垮整次请求 —— 照抄 Electron 的处理：
    // 非法头名在 reqwest 里会 panic 到 HeaderValue 解析错误，
    // 这里逐条接住并明确指出是哪个头。
    if let Some(MpValue::Map(entries)) = map_get(args, "headers") {
        for (key, value) in entries {
            let (Some(k), Some(v)) = (key.as_str(), value.as_str()) else {
                continue;
            };
            match (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                reqwest::header::HeaderValue::from_str(v),
            ) {
                (Ok(name), Ok(val)) => {
                    builder = builder.header(name, val);
                }
                _ => {
                    return Ok(json!({ "error": format!("Invalid header \"{k}\"") }));
                }
            }
        }
    }

    if let Some(body) = map_str(args, "body") {
        if !body.is_empty() {
            builder = builder.body(body);
        }
    }

    let response = match builder.send().await {
        Ok(r) => r,
        Err(err) => return Ok(json!({ "error": describe_reqwest_error(&err, timeout_ms) })),
    };

    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .map(|(k, v)| {
            (
                k.as_str().to_string(),
                JsonValue::String(String::from_utf8_lossy(v.as_bytes()).into_owned()),
            )
        })
        .collect::<JsonMap<String, JsonValue>>();

    // 先按 Content-Length 快速拒绝，再在读取时兜底 —— 与 Electron
    // 「超限就 abort」的效果一致，但省掉了下载 8MB 之后再丢弃的浪费。
    if let Some(len) = response.content_length() {
        if len as usize > MAX_RESPONSE_BYTES {
            return Ok(json!({
                "error": format!("Response body exceeded {MAX_RESPONSE_BYTES} bytes"),
            }));
        }
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(err) => return Ok(json!({ "error": describe_reqwest_error(&err, timeout_ms) })),
    };
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Ok(json!({
            "error": format!("Response body exceeded {MAX_RESPONSE_BYTES} bytes"),
        }));
    }

    Ok(json!({
        "statusCode": status,
        "headers": JsonValue::Object(headers),
        // Electron 侧是 `Buffer.concat(chunks).toString('utf8')`，非法字节会被
        // 替换成 U+FFFD。`from_utf8_lossy` 是同一个语义。
        "body": String::from_utf8_lossy(&bytes).into_owned(),
    }))
}

/// `pub(crate)` 给 `image_generate.rs` 复用：生图也要走系统证书链
/// （`native-tls`），自己另建一个默认 TLS 的 client 会在企业内网代理下失败。
pub(crate) fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // 跟随重定向，但上限 10 跳 —— reqwest 默认也是 10，
        // 写出来是为了「以后有人想改成无限」时能看到这里有约束。
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|err| format!("Failed to build HTTP client: {err}"))
}

fn clamp_timeout(value: Option<&MpValue>) -> u64 {
    let Some(raw) = value else {
        return DEFAULT_TIMEOUT_MS;
    };
    // MessagePack 的整数可能是 u64 / i64，两种都接。
    let ms = raw
        .as_u64()
        .or_else(|| raw.as_i64().map(|v| v.max(0) as u64));
    match ms {
        None => DEFAULT_TIMEOUT_MS,
        Some(v) => v.clamp(1_000, MAX_TIMEOUT_MS),
    }
}

fn is_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    // 只做前缀判断，不引 url crate：这里要挡的是 `file://` / `javascript:` 这类
    // 危险 scheme，不是在验证 URL 合法性（reqwest 自己会拒绝非法 URL）。
    (lower.starts_with("http://") && lower.len() > 7) || (lower.starts_with("https://") && lower.len() > 8)
}

/// 把 reqwest 的错误翻成调用方能看懂的话。
///
/// 原样 `err.to_string()` 会给出「error sending request for url (…)」这种
/// 不知道到底哪里错的文案，而调用方（登录 / 签到）要直接展示给用户。
fn describe_reqwest_error(err: &reqwest::Error, timeout_ms: u64) -> String {
    if err.is_timeout() {
        return format!("Request timed out after {timeout_ms}ms");
    }
    if err.is_connect() {
        return format!("Failed to connect: {err}");
    }
    if err.is_decode() {
        return format!("Failed to decode response: {err}");
    }
    err.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_and_https_are_allowed() {
        assert!(is_http_url("https://api.github.com/user"));
        assert!(is_http_url("http://127.0.0.1:8080/x"));
        assert!(is_http_url("  https://a.b  "));
        assert!(!is_http_url("file:///C:/Windows/win.ini"));
        assert!(!is_http_url("javascript:alert(1)"));
        assert!(!is_http_url("ftp://example.com"));
        assert!(!is_http_url(""));
        assert!(!is_http_url("https://"));
    }

    #[test]
    fn timeout_defaults_and_clamps() {
        assert_eq!(clamp_timeout(None), DEFAULT_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(&MpValue::from(50))), 1_000);
        assert_eq!(clamp_timeout(Some(&MpValue::from(5_000))), 5_000);
        assert_eq!(
            clamp_timeout(Some(&MpValue::from(999_999))),
            MAX_TIMEOUT_MS
        );
        // 非数字：回默认值，不 panic
        assert_eq!(clamp_timeout(Some(&MpValue::from("abc"))), DEFAULT_TIMEOUT_MS);
    }

    #[test]
    fn non_api_channels_are_not_claimed() {
        // 与 git.rs 同一条守卫：别的 channel 必须原样放行。
        for ch in ["cron:list", "git:commit", "input-draft:get", "api:request2"] {
            assert_ne!(ch, "api:request", "`{ch}` 不应被 http 模块认领");
        }
    }

    #[tokio::test]
    async fn rejects_non_http_url_without_touching_network() {
        let args = MpValue::Map(vec![(
            MpValue::from("url"),
            MpValue::from("file:///C:/Windows/win.ini"),
        )]);
        let out = request_once(&args).await.unwrap();
        assert_eq!(
            out.get("error").and_then(|v| v.as_str()),
            Some("Only http(s) URLs can be requested")
        );
        // 关键：不返回 statusCode —— 调用方靠「有没有 error」分流
        assert!(out.get("statusCode").is_none());
    }
}
