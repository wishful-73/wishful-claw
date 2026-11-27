//! 远程图片抓取（`image:fetch-base64`，T-208）。
//!
//! ## 这条通道补的是什么
//!
//! 渲染层 `components/chat/ImagePreview.tsx:206` 预览远程图片时调
//! `window.api.fetchImageBase64({ url })`，`:271` 下载时调
//! `window.api.downloadImage({ url, defaultName })`。
//!
//! 这两个名字**从旧实现就只活在 `preload/index.d.ts` 的类型声明里**：
//! `src/preload/index.ts` 的 `api` 对象里没有它们，`src/main` 也没有对应
//! handler（全仓 `grep "fetchImageBase64\s*[:=]"` 只命中 d.ts 一处）。
//! 也就是旧实现 Electron 版里这条路径一直是 `TypeError: ... is not a function`。
//!
//! 结论：**不是壳迁移引入的缺口，是旧实现遗留的死声明**。但它是用户每天会
//! 碰到的路径（聊天里点开一张网络图片），所以在壳侧补齐，而不是跟着旧实现一起烂。
//!
//! ## 为什么不能复用 `api:request`（T-015）
//!
//! `http.rs:162` 的 body 是 `String::from_utf8_lossy(&bytes)` —— 图片字节会被
//! 替换成 U+FFFD，拿回来的 base64 是一张乱码图。通用 HTTP 通道服务的是
//! 「POST + JSON + 读状态码」，天生不管二进制。所以这里另起一条，**只做一件事**：
//! 抓字节 → base64。
//!
//! ## 与 `window.api` 契约的形状对齐
//!
//! `window-api.d.ts:72` 定的是 `{ error?, data?, mimeType? }`。成功时给
//! `data` + `mimeType`，失败只给 `error` 且**不抛异常** —— 调用方
//! （`ImagePreview.tsx:207`）判的是 `result.error || !result.data`，
//! 抛出去会变成「IPC 失败」而不是「这张图取不到」，提示文案就失真了。

use std::time::Duration;

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;
use crate::http::build_client;

/// 与 `api:request` 的默认超时同值：取图不该比一次 API 调用更宽松。
const FETCH_TIMEOUT_MS: u64 = 30_000;

/// 单张图上限。
///
/// `http.rs` 那边是 8 MB（给 JSON/HTML 用的）。图片放宽到 16 MB：
/// 截图和高分辨率照片经常超过 8 MB，而 base64 之后还要再乘 1.37 倍，
/// 再大就该走 `fs:download-file-copy` 那条「不经过 IPC 塞整张图」的路了。
const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;

/// 返回 `None` 表示不归本模块管。
pub async fn handle(channel: &str, args: &MpValue) -> Option<Result<JsonValue, String>> {
    // 前缀守卫。**这一行不能省** —— 见 `git.rs` 的教训（T-014）：
    // 模块里只要有「无匹配就 Err」的路径，又无条件 return Some，
    // 就会把 dispatch 后面所有层吃掉。
    if channel != "image:fetch-base64" {
        return None;
    }
    Some(fetch_once(args).await)
}

async fn fetch_once(args: &MpValue) -> Result<JsonValue, String> {
    // 载荷有两种形状：`{ url }` 与裸字符串。d.ts 两个都接受
    // （`string | { url: string }`），`ImagePreview.tsx:206` 传的是对象。
    let url = map_str(args, "url")
        .or_else(|| args.as_str().map(|s| s.to_string()))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    if !is_http_url(&url) {
        // Ok 而不是 Err：理由同 `http.rs:70`，调用方要先拿到 `{ error }` 才能走文案分支。
        return Ok(json!({ "error": "Only http(s) URLs can be fetched" }));
    }

    let client = match build_client() {
        Ok(c) => c,
        Err(err) => return Ok(json!({ "error": err })),
    };

    let response = match client
        .get(&url)
        .timeout(Duration::from_millis(FETCH_TIMEOUT_MS))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let reason = if err.is_timeout() {
                format!("Image request timed out after {FETCH_TIMEOUT_MS}ms")
            } else if err.is_connect() {
                format!("Failed to connect: {err}")
            } else {
                err.to_string()
            };
            return Ok(json!({ "error": reason }));
        }
    };

    if !response.status().is_success() {
        return Ok(json!({
            "error": format!("Image request failed with status {}", response.status().as_u16()),
        }));
    }

    // 先按 Content-Length 快速拒绝，省掉「下载 16 MB 再丢弃」的浪费。
    if let Some(len) = response.content_length() {
        if len as usize > MAX_IMAGE_BYTES {
            return Ok(json!({
                "error": format!("Image exceeded {MAX_IMAGE_BYTES} bytes"),
            }));
        }
    }

    let declared = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or(v).trim().to_ascii_lowercase());

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(err) => return Ok(json!({ "error": err.to_string() })),
    };
    if bytes.len() > MAX_IMAGE_BYTES {
        return Ok(json!({
            "error": format!("Image exceeded {MAX_IMAGE_BYTES} bytes"),
        }));
    }
    if bytes.is_empty() {
        return Ok(json!({ "error": "Image response was empty" }));
    }

    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);

    // 服务端给的 Content-Type 优先（`image/svg+xml` 这类嗅探不出来），
    // 拿不到或不是 `image/*` 时退回按魔数判断 —— 有些图床把图当
    // `application/octet-stream` 发。
    let mime = match declared.filter(|m| m.starts_with("image/")) {
        Some(m) => m,
        None => sniff_mime(&bytes).unwrap_or("application/octet-stream").to_string(),
    };

    Ok(json!({ "data": encoded, "mimeType": mime }))
}

/// 只做前缀判断，不引 `url` crate —— 这里要挡的是 `file://` / `javascript:`
/// 这类危险 scheme，不是在验证 URL 合法性（reqwest 自己会拒绝非法 URL）。
///
/// 与 `http.rs::is_http_url` 同语义，各写一份是因为那边是私有函数，
/// 而为了一行判断把它提成 `pub(crate)` 反而模糊了「两个模块各有自己的入参约束」。
fn is_http_url(url: &str) -> bool {
    if url.is_empty() {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") && lower.len() > 7) || (lower.starts_with("https://") && lower.len() > 8)
}

/// 按魔数认出常见图片格式。
///
/// 只认这几种：聊天里出现的网络图基本就这些，认不出就交给调用方
/// （`ImagePreview` 有 `detectImageExtensionFromBase64` 兜底）。
fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_fetch_channel_is_claimed() {
        for ch in ["image:persist-chat", "image:download", "api:request", "image:fetch-base64-x"] {
            assert!(handle(ch, &MpValue::Nil).await.is_none(), "`{ch}` 不该被 image_fetch 认领");
        }
    }

    #[tokio::test]
    async fn rejects_non_http_urls_without_throwing() {
        for url in ["file:///C:/secret.png", "javascript:alert(1)", "", "ftp://x/y.png"] {
            let args = MpValue::Map(vec![(
                MpValue::String("url".into()),
                MpValue::String(url.into()),
            )]);
            let result = handle("image:fetch-base64", &args).await.expect("本模块认这条通道");
            let payload = result.expect("非 http 是 Ok，不是 Err");
            assert!(
                payload["error"].is_string(),
                "`{url}` 应回 error 而不是抛异常，实际: {payload}"
            );
        }
    }

    #[tokio::test]
    async fn accepts_bare_string_payload() {
        // d.ts 允许 `string | { url }`；裸字符串走 file:// 会被拒，但**不能 panic**
        let result = handle("image:fetch-base64", &MpValue::String("file:///x.png".into()))
            .await
            .expect("本模块认这条通道");
        assert!(result.expect("Ok").get("error").is_some());
    }

    #[test]
    fn http_url_guard_matches_http_module_semantics() {
        assert!(is_http_url("https://example.com/a.png"));
        assert!(is_http_url("http://127.0.0.1:8080/a.png"));
        // 只有协议头、没有主机，不算合法
        assert!(!is_http_url("https://"));
        assert!(!is_http_url("http://"));
        assert!(!is_http_url("  "));
        assert!(!is_http_url("data:image/png;base64,AAAA"));
    }

    #[test]
    fn sniffs_magic_numbers() {
        assert_eq!(sniff_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(
            sniff_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00]),
            Some("image/png")
        );
        assert_eq!(sniff_mime(b"GIF89a\x01\x00"), Some("image/gif"));
        assert_eq!(sniff_mime(b"RIFF\x00\x00\x00\x00WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_mime(b"BM\x00\x00"), Some("image/bmp"));
        assert_eq!(sniff_mime(b"<html>"), None);
        assert_eq!(sniff_mime(&[]), None);
    }
}
