//! 反向 `image:generate`（T-162 / 2026-11-08）。
//!
//! ## 为什么需要它
//!
//! agent 的 `ImageGenerate` 工具（`AgentRuntimeImageExecutor.cs`）把参数转给壳，
//! 壳侧一条没接 ⇒ 回来的是「Tauri 壳尚未实现该反向请求」，用户看到的是
//! 「生成图片失败」，没人知道是壳少了一段。
//!
//! ## 语义照抄旧实现，三份源码合起来才是完整行为
//!
//! 1. `image-reverse-handler.ts` —— 参数默认值、请求体、错误文案。
//! 2. `image-endpoint.ts::resolveImageEndpoint` —— 走哪家、用哪个模型。
//! 3. `image-endpoint.ts::resolveExplicitImageEndpoint` —— 设置里显式指定了
//!    图片服务商/模型时，**必须照它来**，配不到就报错，不能悄悄换一家。
//!    理由在旧实现注释里：静默替换等于把用户的选择抹掉且界面上看不出来。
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
//! 旧实现是 120 s。生图确实慢，但挂死的网络不能一直占着反向请求的槽位。

use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{mp_to_json, read_provider_store};
use crate::http::build_client;

/// 与旧实现 `IMAGE_REQUEST_TIMEOUT_MS` 一致。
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
                    // T-597：生成图必须落盘。上游 `url` 是临时链接，过期后历史消息
                    // 里的图就裂了 —— 拿到 b64 就写一份到 `images/{yyyy-MM}/`，
                    // 返回值多带一个 `filePath`（渲染端优先用它）。
                    let b64 = img.get("b64_json").and_then(JsonValue::as_str);
                    let file_path = b64.and_then(|b64| crate::image::persist_media_b64(data_dir, b64));
                    json!({
                        "url": img.get("url").cloned().unwrap_or(JsonValue::Null),
                        "b64_json": img.get("b64_json").cloned().unwrap_or(JsonValue::Null),
                        "revised_prompt": img.get("revised_prompt").cloned().unwrap_or(JsonValue::Null),
                        "filePath": file_path.map(|p| p.to_string_lossy().to_string()),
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
/// 优先取启用的；全被禁用时才退回到全部图片模型 —— 与旧实现一致：用户显式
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
mod tests;
