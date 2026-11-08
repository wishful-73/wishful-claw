//! 反向 `image:generate`（T-162 / 2026-11-08）。
//!
//! ## 为什么需要它
//!
//! agent 的 `ImageGenerate` 工具（`AgentRuntimeImageExecutor.cs`）把参数转给壳，
//! 壳侧一条没接 ⇒ 回来的是「Tauri 壳尚未实现该反向请求」，用户看到的是
//! 「生成图片失败」，没人知道是壳少了一段。
//!
//! ## 语义照抄主仓，三份源码合起来才是完整行为
//!
//! 1. `image-reverse-handler.ts` —— 参数默认值、请求体、错误文案。
//! 2. `image-endpoint.ts::resolveImageEndpoint` —— 走哪家、用哪个模型。
//! 3. `image-endpoint.ts::resolveExplicitImageEndpoint` —— 设置里显式指定了
//!    图片服务商/模型时，**必须照它来**，配不到就报错，不能悄悄换一家。
//!    理由在主仓注释里：静默替换等于把用户的选择抹掉且界面上看不出来。
//!
//! ## 两个容易写错的地方
//!
//! - **只给官方 OpenAI 发 `quality` / `style` / `n`**。兼容端点（智谱、DeepSeek 之类）
//!   要么拒收要么静默忽略，发过去会让请求直接 400，看着像「这个服务商不支持生图」。
//! - **没配 `apiKey` 的服务商要跳过**，不能拿空 key 去撞 —— 撞出来是 401，
//!   文案会误导成「key 不对」。
//!
//! ## 超时
//!
//! 主仓是 120 s。生图确实慢，但挂死的网络不能一直占着反向请求的槽位。

use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{mp_to_json, read_provider_store};
use crate::http::build_client;

/// 与主仓 `IMAGE_REQUEST_TIMEOUT_MS` 一致。
const IMAGE_REQUEST_TIMEOUT_SECS: u64 = 120;

const OFFICIAL_OPENAI_HOST: &str = "api.openai.com";

/// 用户没声明图片模型时按 host 兜底的模型。
///
/// 刻意短：猜一个不存在的模型比让用户自己声明更糟 —— 前者报的是服务商的
/// 404，用户完全看不出问题在自己这边。
const KNOWN_IMAGE_MODELS: &[(&str, &str)] = &[
    ("open.bigmodel.cn", "cogview-3-flash"),
    (OFFICIAL_OPENAI_HOST, "gpt-image-1"),
];

/// 解析出来的生图端点。
#[derive(Debug)]
struct ImageEndpoint {
    base_url: String,
    api_key: String,
    model: String,
    provider_name: String,
    official_openai: bool,
}

/// 反向入口。与 `reverse.rs` 其它分支同形：拿 mpv 参数，回 JSON。
///
/// 只吃 `data_dir` 而不是 `&AppState`：调用方在 `spawn` 里跑（生图要等网络），
/// `State<'_, AppState>` 借的是 app 的生命周期，跨不进 `'static`。
pub async fn handle_reverse(data_dir: &std::path::Path, params: &MpValue) -> JsonValue {
    let args = mp_to_json(params);
    generate(data_dir, &args).await
}

async fn generate(data_dir: &std::path::Path, args: &JsonValue) -> JsonValue {
    let prompt = read_string(args.get("prompt"));
    if prompt.is_empty() {
        return failure("prompt is required");
    }

    let size = {
        let raw = read_string(args.get("size"));
        if raw.is_empty() {
            "1024x1024".to_string()
        } else {
            raw
        }
    };
    let quality = text_or(args.get("quality"), "standard");
    let style = text_or(args.get("style"), "vivid");
    // 工具执行器发的是 `count`，`n` 是旧调用方还在用的名字。
    let requested = args
        .get("count")
        .and_then(JsonValue::as_f64)
        .or_else(|| args.get("n").and_then(JsonValue::as_f64));
    let n = requested
        .filter(|v| *v > 0.0)
        .map(|v| v.min(4.0) as u64)
        .unwrap_or(1);

    let store = read_provider_store(data_dir);
    let providers: Vec<JsonValue> = store
        .get("state")
        .and_then(|s| s.get("providers"))
        .and_then(JsonValue::as_array)
        .cloned()
        .unwrap_or_default();

    let explicit_provider_id = read_string(args.get("imageProviderId"));
    let explicit_model_id = read_string(args.get("imageModelId"));

    let endpoint = if !explicit_provider_id.is_empty() || !explicit_model_id.is_empty() {
        match resolve_explicit(&providers, &explicit_provider_id, &explicit_model_id) {
            Ok(found) => found,
            Err(message) => return failure(&message),
        }
    } else {
        let active_provider_id = store
            .get("state")
            .and_then(|s| s.get("activeProviderId"))
            .map(|v| read_string(Some(v)))
            .unwrap_or_default();
        resolve_endpoint(
            &providers,
            &active_provider_id,
            &read_string(args.get("model")),
        )
    };

    let Some(endpoint) = endpoint else {
        return failure(
            "Image generation is unavailable: no configured provider exposes image generation. \
             Add an image model to a provider under Settings → Models, or switch to a provider \
             that offers one.",
        );
    };

    let url = format!("{}/images/generations", endpoint.base_url);
    // `quality` / `style` / `n` 是 OpenAI 专有字段，兼容端点会拒收或误读。
    let body = if endpoint.official_openai {
        json!({
            "model": endpoint.model,
            "prompt": prompt,
            "size": size,
            "quality": quality,
            "style": style,
            "n": n,
        })
    } else {
        json!({ "model": endpoint.model, "prompt": prompt, "size": size })
    };

    let client = match build_client() {
        Ok(client) => client,
        Err(err) => return failure(&format!("Image generation request failed: {err}")),
    };

    let response = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {}", endpoint.api_key))
        .timeout(Duration::from_secs(IMAGE_REQUEST_TIMEOUT_SECS))
        .body(body.to_string())
        .send()
        .await;

    let response = match response {
        Ok(response) => response,
        Err(err) => {
            if err.is_timeout() {
                return failure(&format!(
                    "Image generation timed out after {}s",
                    IMAGE_REQUEST_TIMEOUT_SECS
                ));
            }
            return failure(&format!("Image generation request failed: {err}"));
        }
    };

    let status = response.status();
    let raw = response.text().await.unwrap_or_default();

    if !status.is_success() {
        return failure(&format!(
            "Image generation failed (HTTP {} via {}): {}",
            status.as_u16(),
            endpoint.provider_name,
            summarize_api_error(&raw)
        ));
    }

    let data: JsonValue = serde_json::from_str(&raw).unwrap_or(JsonValue::Null);
    let images: Vec<JsonValue> = data
        .get("data")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .map(|img| {
                    json!({
                        "url": img.get("url").cloned().unwrap_or(JsonValue::Null),
                        "b64_json": img.get("b64_json").cloned().unwrap_or(JsonValue::Null),
                        "revised_prompt": img.get("revised_prompt").cloned().unwrap_or(JsonValue::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    json!({ "success": true, "images": images })
}

fn failure(message: &str) -> JsonValue {
    json!({ "success": false, "error": message })
}

/// `readString`：只认字符串，trim 后返回。
fn read_string(value: Option<&JsonValue>) -> String {
    value
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

fn text_or(value: Option<&JsonValue>, fallback: &str) -> String {
    let raw = read_string(value);
    if raw.is_empty() {
        fallback.to_string()
    } else {
        raw
    }
}

/// `new URL(baseUrl).hostname` 的最小等价实现。
///
/// 这里只需要和两个已知 host 比大小写不敏感的等值，不需要完整 URL 解析
/// —— 引 `url` crate 只为这一个比较不值当。取 `://` 之后到第一个
/// `/` `?` `#` 之前的部分，再去掉端口，然后小写化。
fn host_of(url: &str) -> String {
    let rest = match url.find("://") {
        Some(index) => &url[index + 3..],
        None => url,
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    // 用户信息 `user:pass@host` —— 取 @ 之后
    let host = authority.rsplit('@').next().unwrap_or(authority);
    // IPv6 `[::1]:8080` 与普通 `host:8080` 都按「最后一个冒号后面是端口」处理；
    // `]` 之后才可能出现端口，避免把 IPv6 本体切掉。
    let host = match host.rfind(']') {
        Some(close) => &host[..=close],
        None => host.split(':').next().unwrap_or(host),
    };
    host.to_ascii_lowercase()
}

fn normalized_base_url(provider: &JsonValue) -> String {
    let raw = read_string(provider.get("baseUrl"));
    let base = if raw.is_empty() {
        "https://api.openai.com/v1".to_string()
    } else {
        raw
    };
    base.trim_end_matches('/').to_string()
}

fn provider_name(provider: &JsonValue, base_url: &str) -> String {
    let name = read_string(provider.get("name"));
    if !name.is_empty() {
        return name;
    }
    let id = read_string(provider.get("id"));
    if !id.is_empty() {
        return id;
    }
    host_of(base_url)
}

fn endpoint_from(provider: &JsonValue, model: String) -> ImageEndpoint {
    let base_url = normalized_base_url(provider);
    let official_openai = host_of(&base_url) == OFFICIAL_OPENAI_HOST;
    ImageEndpoint {
        provider_name: provider_name(provider, &base_url),
        base_url,
        api_key: read_string(provider.get("apiKey")),
        model,
        official_openai,
    }
}

/// 服务商里声明的图片模型（`category === 'image'`）。
///
/// 优先取启用的；全被禁用时才退回到全部图片模型 —— 与主仓一致：用户显式
/// 禁用是「别自动挑这个」，但整组都禁时总比彻底不能生图强。
fn declared_image_model(provider: &JsonValue, preferred: &str) -> String {
    let models: Vec<&JsonValue> = provider
        .get("models")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|m| {
                    m.get("category")
                        .and_then(JsonValue::as_str)
                        .map(|c| c == "image")
                        .unwrap_or(false)
                })
                .collect()
        })
        .unwrap_or_default();

    let enabled: Vec<&&JsonValue> = models
        .iter()
        .filter(|m| {
            m.get("enabled")
                .and_then(JsonValue::as_bool)
                .map(|v| v)
                .unwrap_or(true)
        })
        .collect();
    let candidates: Vec<&&JsonValue> = if enabled.is_empty() {
        models.iter().collect()
    } else {
        enabled
    };

    if !preferred.is_empty()
        && candidates
            .iter()
            .any(|m| read_string(m.get("id")) == preferred)
    {
        return preferred.to_string();
    }
    candidates
        .first()
        .map(|m| read_string(m.get("id")))
        .unwrap_or_default()
}

/// 走哪家：当前对话的服务商优先，其次任何能生图的服务商；都没有就返回 None。
fn resolve_endpoint(
    providers: &[JsonValue],
    active_provider_id: &str,
    requested_model: &str,
) -> Option<ImageEndpoint> {
    // 没配 key 的服务商直接跳过 —— 拿空 key 去撞只会拿回 401，
    // 文案会把「没配」误导成「配错了」。
    let usable: Vec<&JsonValue> = providers
        .iter()
        .filter(|p| !read_string(p.get("apiKey")).is_empty())
        .collect();

    let active = usable
        .iter()
        .copied()
        .find(|p| read_string(p.get("id")) == active_provider_id);

    let mut ordered: Vec<&JsonValue> = Vec::with_capacity(usable.len());
    if let Some(active) = active {
        ordered.push(active);
        ordered.extend(usable.iter().copied().filter(|p| !std::ptr::eq(*p, active)));
    } else {
        ordered.extend(usable.iter().copied());
    }

    for provider in ordered {
        let base_url = normalized_base_url(provider);
        let host = host_of(&base_url);
        let known_model = KNOWN_IMAGE_MODELS
            .iter()
            .find(|(h, _)| *h == host)
            .map(|(_, m)| *m)
            .unwrap_or_default();
        let declared = declared_image_model(provider, requested_model);
        let model = if !declared.is_empty() {
            declared
        } else if !requested_model.is_empty() {
            requested_model.to_string()
        } else {
            known_model.to_string()
        };
        if model.is_empty() {
            continue;
        }
        return Some(endpoint_from(provider, model));
    }

    None
}

/// 设置里显式指定了图片服务商/模型。
///
/// 这是**指令不是偏好**：配不到就报错，不回落 `resolve_endpoint`。静默换一家
/// 会在用户不知情时用别人的模型出图，界面上一点痕迹都没有。
fn resolve_explicit(
    providers: &[JsonValue],
    explicit_provider_id: &str,
    explicit_model_id: &str,
) -> Result<Option<ImageEndpoint>, String> {
    let Some(provider) = providers
        .iter()
        .find(|p| read_string(p.get("id")) == explicit_provider_id)
    else {
        return Err(format!(
            "Image generation model is unavailable: provider '{explicit_provider_id}' no longer \
             exists. Pick another one under Settings → 模型管理."
        ));
    };

    if read_string(provider.get("apiKey")).is_empty() {
        let label = {
            let name = read_string(provider.get("name"));
            if name.is_empty() {
                explicit_provider_id.to_string()
            } else {
                name
            }
        };
        return Err(format!(
            "Image generation model is unavailable: provider '{label}' has no API key. \
             Add one under Settings → Providers."
        ));
    }

    // 模型必须在该服务商声明过 —— 否则请求发出去只会拿回服务商的 404，
    // 用户看到的是「模型不存在」，却在设置里明明写着。
    let declared = provider
        .get("models")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .any(|m| read_string(m.get("id")) == explicit_model_id)
        })
        .unwrap_or(false);
    if !declared {
        let label = {
            let name = read_string(provider.get("name"));
            if name.is_empty() {
                explicit_provider_id.to_string()
            } else {
                name
            }
        };
        return Err(format!(
            "Image generation model is unavailable: model '{explicit_model_id}' no longer exists \
             in provider '{label}'. Pick another one under Settings → 模型管理."
        ));
    }

    Ok(Some(endpoint_from(provider, explicit_model_id.to_string())))
}

/// 把上游的报错压成一句人能读的话。
///
/// 工具卡片会把这句直接给用户看，所以不能吐原始 HTTP dump。
fn summarize_api_error(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return "no response body".to_string();
    }
    // 常见于网关/代理返回的 HTML 错误页
    if text.starts_with('<') {
        return "provider returned a non-JSON error page".to_string();
    }

    if let Ok(parsed) = serde_json::from_str::<JsonValue>(text) {
        if let Some(error) = parsed.get("error") {
            // `error` 既可能是字符串，也可能是 `{ message }`
            let nested = if error.is_object() {
                read_string(error.get("message"))
            } else {
                read_string(Some(error))
            };
            if !nested.is_empty() {
                return nested;
            }
        }
        let direct = read_string(parsed.get("message"));
        if !direct.is_empty() {
            return direct;
        }
    }

    if text.chars().count() > 300 {
        let mut truncated: String = text.chars().take(300).collect();
        truncated.push('…');
        truncated
    } else {
        text.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(id: &str, api_key: &str, base_url: &str, models: JsonValue) -> JsonValue {
        json!({
            "id": id,
            "name": format!("{id}-name"),
            "apiKey": api_key,
            "baseUrl": base_url,
            "models": models,
        })
    }

    #[test]
    fn host_of_strips_scheme_port_and_path() {
        assert_eq!(host_of("https://api.openai.com/v1"), "api.openai.com");
        assert_eq!(host_of("https://API.OpenAI.com:8443/x"), "api.openai.com");
        assert_eq!(host_of("http://127.0.0.1:11434/v1"), "127.0.0.1");
        // 用户信息不能算进 host
        assert_eq!(host_of("https://user:pw@open.bigmodel.cn/x"), "open.bigmodel.cn");
        // 没有 scheme 也要能解
        assert_eq!(host_of("api.openai.com/v1"), "api.openai.com");
    }

    #[test]
    fn skips_providers_without_api_key() {
        let providers = vec![
            provider("nokey", "", "https://api.openai.com/v1", json!([])),
            provider("has", "sk-1", "https://api.openai.com/v1", json!([])),
        ];
        // active 指向没 key 的那家，必须往后找，不能报「配不到」
        let endpoint = resolve_endpoint(&providers, "nokey", "").expect("应回落到有 key 的服务商");
        assert_eq!(endpoint.model, "gpt-image-1");
        assert_eq!(endpoint.api_key, "sk-1");
        assert!(endpoint.official_openai);
    }

    #[test]
    fn prefers_declared_image_model_over_known_host_default() {
        let providers = vec![provider(
            "zhipu",
            "sk-1",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([
                { "id": "glm-4", "category": "text" },
                { "id": "cogview-4", "category": "image" }
            ]),
        )];
        let endpoint = resolve_endpoint(&providers, "zhipu", "").expect("应解析到 zhipu");
        assert_eq!(endpoint.model, "cogview-4");
        // 兼容端点不算官方 OpenAI —— 多发的 quality/style/n 会被拒
        assert!(!endpoint.official_openai);
    }

    #[test]
    fn requested_model_must_be_declared_when_no_image_model_exists() {
        // 声明了 text 模型，没有 image 模型 ⇒ 用请求里的 model 兜底
        let providers = vec![provider(
            "custom",
            "sk-1",
            "https://example.com/v1",
            json!([{ "id": "glm-4", "category": "text" }]),
        )];
        let endpoint = resolve_endpoint(&providers, "custom", "my-image").expect("应解析");
        assert_eq!(endpoint.model, "my-image");
    }

    #[test]
    fn returns_none_when_no_provider_can_generate_images() {
        let providers = vec![provider(
            "custom",
            "sk-1",
            "https://example.com/v1",
            json!([{ "id": "glm-4", "category": "text" }]),
        )];
        // 没有 known host、没有声明图片模型、调用方也没指定 ⇒ 无解
        assert!(resolve_endpoint(&providers, "custom", "").is_none());
    }

    #[test]
    fn explicit_route_errors_instead_of_falling_back() {
        let providers = vec![provider(
            "zhipu",
            "sk-1",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([{ "id": "cogview-4", "category": "image" }]),
        )];

        // 服务商没了
        let err = resolve_explicit(&providers, "gone", "cogview-4").unwrap_err();
        assert!(err.contains("provider 'gone' no longer exists"), "{err}");

        // 模型没了
        let err = resolve_explicit(&providers, "zhipu", "cogview-9").unwrap_err();
        assert!(err.contains("model 'cogview-9' no longer exists"), "{err}");

        // 正常命中
        let endpoint = resolve_explicit(&providers, "zhipu", "cogview-4")
            .expect("不该报错")
            .expect("应解析出端点");
        assert_eq!(endpoint.model, "cogview-4");
    }

    #[test]
    fn explicit_route_rejects_provider_without_api_key() {
        let providers = vec![provider(
            "zhipu",
            "",
            "https://open.bigmodel.cn/api/paas/v4",
            json!([{ "id": "cogview-4", "category": "image" }]),
        )];
        let err = resolve_explicit(&providers, "zhipu", "cogview-4").unwrap_err();
        assert!(err.contains("has no API key"), "{err}");
    }

    #[test]
    fn summarizes_json_and_html_errors() {
        assert_eq!(summarize_api_error(""), "no response body");
        assert_eq!(
            summarize_api_error("<html>502</html>"),
            "provider returned a non-JSON error page"
        );
        assert_eq!(
            summarize_api_error(r#"{"error":{"message":"quota exceeded"}}"#),
            "quota exceeded"
        );
        assert_eq!(
            summarize_api_error(r#"{"error":"bad key"}"#),
            "bad key"
        );
        assert_eq!(
            summarize_api_error(r#"{"message":"nope"}"#),
            "nope"
        );
        let long = "x".repeat(400);
        let summary = summarize_api_error(&long);
        assert_eq!(summary.chars().count(), 301);
        assert!(summary.ends_with('…'));
    }

    /// 端到端：读 provider store → 发请求 → 解响应。
    ///
    /// 用本地 mock server 而不是真 key：这样才能断言**请求体形状**（兼容端点
    /// 不能带 `quality` / `style` / `n`）和 `Authorization` 头，又不依赖外面
    /// 的额度和网络。真 key 那条路只在真机验，形状对齐靠这条守着。
    #[test]
    fn posts_compatible_body_and_parses_images() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("mock server 起不来");
        let port = listener.local_addr().unwrap().port();

        let captured = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let captured_in_server = std::sync::Arc::clone(&captured);
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("没收到连接");

            // 先读到头结束，再按 content-length 读完 body —— 只读到 `\r\n\r\n`
            // 会漏掉请求体，断言请求体时就抓瞎。
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut chunk).expect("读请求失败");
                if n == 0 {
                    break raw.len();
                }
                raw.extend_from_slice(&chunk[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };

            let head = String::from_utf8_lossy(&raw[..header_end]).to_ascii_lowercase();
            let content_length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while raw.len() < header_end + content_length {
                let n = stream.read(&mut chunk).expect("读 body 失败");
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..n]);
            }

            *captured_in_server.lock().unwrap() =
                String::from_utf8_lossy(&raw).to_string();

            let body = r#"{"data":[{"url":"https://example.com/1.png","revised_prompt":"一只猫，油彩"}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).expect("回响应失败");
            stream.flush().ok();
        });

        // ── 造一份 provider store ──
        let dir = std::env::temp_dir().join(format!(
            "wishful-image-gen-test-{}",
            std::process::id()
        ));
        let provider_dir = dir.join("ai-provider");
        std::fs::create_dir_all(&provider_dir).expect("建目录失败");
        std::fs::write(
            provider_dir.join("index.json"),
            r#"{"providerIds":["local"],"state":{"activeProviderId":"local"},"version":1}"#,
        )
        .unwrap();
        std::fs::write(
            provider_dir.join("provider-local.json"),
            format!(
                r#"{{"id":"local","name":"Local","apiKey":"sk-test","baseUrl":"http://127.0.0.1:{port}/v1","models":[{{"id":"cogview-4","category":"image"}}]}}"#
            ),
        )
        .unwrap();

        let args = json!({
            "prompt": "一只猫",
            "count": 2,
            "quality": "hd",
            "style": "vivid",
        });
        let result = tauri::async_runtime::block_on(generate(&dir, &args));
        server.join().expect("mock server 线程挂了");
        let _ = std::fs::remove_dir_all(&dir);

        // ── 断言响应 ──
        assert_eq!(result.get("success").and_then(JsonValue::as_bool), Some(true), "{result}");
        let images = result.get("images").and_then(JsonValue::as_array).expect("缺 images");
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].get("url").and_then(JsonValue::as_str), Some("https://example.com/1.png"));
        assert_eq!(
            images[0].get("revised_prompt").and_then(JsonValue::as_str),
            Some("一只猫，油彩")
        );

        // ── 断言请求 ──
        let request = captured.lock().unwrap().clone();
        let (headers, body) = request.split_once("\r\n\r\n").expect("请求没有 body");
        let headers_lower = headers.to_ascii_lowercase();
        assert!(headers_lower.starts_with("post /v1/images/generations"), "{headers}");
        assert!(
            headers_lower.contains("authorization: bearer sk-test"),
            "Authorization 头不对：{headers}"
        );

        let body: JsonValue = serde_json::from_str(body).expect("请求体不是 JSON");
        assert_eq!(body.get("model").and_then(JsonValue::as_str), Some("cogview-4"));
        assert_eq!(body.get("prompt").and_then(JsonValue::as_str), Some("一只猫"));
        assert_eq!(body.get("size").and_then(JsonValue::as_str), Some("1024x1024"));
        // 兼容端点：这三个 OpenAI 专有字段必须**不在**请求体里，
        // 带了会让上游 400，看起来像「这家不支持生图」。
        assert!(body.get("quality").is_none(), "兼容端点不该带 quality：{body}");
        assert!(body.get("style").is_none(), "兼容端点不该带 style：{body}");
        assert!(body.get("n").is_none(), "兼容端点不该带 n：{body}");
    }

    /// 上游 401 要把 message 抽出来，而不是把整段 JSON 甩给用户。
    #[test]
    fn reports_upstream_error_message() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("mock server 起不来");
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("没收到连接");
            // 请求体不用读全 —— 回完 401 就 close，reqwest 那边能拿到完整响应。
            let mut chunk = [0u8; 4096];
            let _ = stream.read(&mut chunk);
            let body = r#"{"error":{"message":"Incorrect API key provided"}}"#;
            let response = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).expect("回响应失败");
            stream.flush().ok();
        });

        let dir = std::env::temp_dir().join(format!(
            "wishful-image-gen-401-{}",
            std::process::id()
        ));
        let provider_dir = dir.join("ai-provider");
        std::fs::create_dir_all(&provider_dir).expect("建目录失败");
        std::fs::write(
            provider_dir.join("index.json"),
            r#"{"providerIds":["local"],"state":{"activeProviderId":"local"},"version":1}"#,
        )
        .unwrap();
        std::fs::write(
            provider_dir.join("provider-local.json"),
            format!(
                r#"{{"id":"local","name":"Local","apiKey":"sk-bad","baseUrl":"http://127.0.0.1:{port}/v1","models":[{{"id":"cogview-4","category":"image"}}]}}"#
            ),
        )
        .unwrap();

        let result = tauri::async_runtime::block_on(generate(&dir, &json!({ "prompt": "猫" })));
        server.join().expect("mock server 线程挂了");
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(result.get("success").and_then(JsonValue::as_bool), Some(false));
        let error = result.get("error").and_then(JsonValue::as_str).unwrap_or_default();
        assert!(error.contains("HTTP 401"), "{error}");
        assert!(error.contains("via Local"), "错误文案要带服务商名：{error}");
        assert!(error.contains("Incorrect API key provided"), "要把上游 message 抽出来：{error}");
    }
}
