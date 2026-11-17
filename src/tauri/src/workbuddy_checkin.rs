//! workbuddy 每日签到调度器（T-356）。
//!
//! ## 为什么这个文件现在才出现
//!
//! Electron 侧的 `src/main/lib/workbuddy-checkin-scheduler.ts` 在 `95eca6b`
//! 「T-170/T-171: Electron 连根拔除」时随整个 `src/main/` 被删；`e50ad9c`
//! （T-298）还原「授权 AI 服务商」全链时只还原了渲染端那 8 个文件，主进程这半
//! 从未补回。结果是：设置页开关在（默认还显示为开）、签到接口在、语言包文案
//! 「应用运行时每天自动领一次」也在，**唯独没有执行者**。
//!
//! ## 口径（2026-10-23 定，照抄原实现，不重新设计）
//!
//! | 项 | 值 |
//! |---|---|
//! | 触发时刻 | 北京时间 08:00 之后，再按日期错开 1~10 分钟 |
//! | 一天几次 | **一次**；失败不重试，留给用户手动点 |
//! | 状态 | `<data_dir>/workbuddy-checkin.json` 的 `lastAttemptDate`（北京日期） |
//! | 写盘顺序 | **先落盘再请求** —— 失败也不在当天重试，免得反复捅服务端 |
//! | 续期 | 请求前先续（token 是小时级，整夜挂着 8:00 必 401）；续期失败当天放弃 |
//!
//! 错开为什么用日期做种子：原实现注释写得很清楚 —— 每分钟重新随机会让触发时刻
//! 一直往后漂，永远等不到。
//!
//! ## 为什么落在 Rust 壳里，而不是搬回 sidecar
//!
//! provider 数据现在归 `bridge::provider_store` 管（一 provider 一文件 + index），
//! 而签到要**回写续期后的 token**。Node 侧再写一份 = 两个写者抢同一目录，
//! 正是 T-347 那类并发隐患的温床。壳进程本身就是常驻体，窗口收到托盘也不影响。
//!
//! ## 与原实现的差异（只有一处）
//!
//! 原实现是「每分钟 tick 但每分钟重新随机」式的 `setInterval`；这里同样每分钟
//! 一跳，首跳立即执行 —— 等价于原实现 `whenReady` 后先跑一次。

use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, Timelike, Utc};
use serde_json::{json, Value as JsonValue};

use crate::bridge::{provider_file, read_provider_file, read_provider_store};
use crate::log;

const SCOPE: &str = "workbuddy-checkin";
const STATE_FILE_NAME: &str = "workbuddy-checkin.json";
/// 北京时间的起始分钟数（08:00）。
const CHECKIN_START_MINUTE: u32 = 8 * 60;
/// 08:00 之后再错开的上限（分钟）。
const MAX_DELAY_MINUTES: u32 = 10;
const TICK: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const USER_AGENT: &str = "WorkBuddy/5.5.6";
const PRESS_PATH: &str = "/billing/meter/daily-checkin";
const REFRESH_PATH: &str = "/v2/plugin/auth/token/refresh";
/// 服务端「今天已经签过」。
const CODE_ALREADY: i64 = 10001;
/// 到期前 5 分钟就换，别卡在边界上。
const REFRESH_AHEAD_MS: i64 = 5 * 60 * 1000;
const CN_OFFSET_MS: i64 = 8 * 60 * 60 * 1000;
/// 会走签到的内置服务商。
const CHECKIN_BUILTIN_IDS: [&str; 2] = ["workbuddy", "workbuddy-ai"];

// ───────────────────────── 纯函数（单测直接喂边界值） ─────────────────────────

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 北京时间的日期与当日分钟数。不读时钟 —— 调用方给毫秒。
fn beijing_clock(now_ms: i64) -> Option<(String, u32)> {
    let shifted = DateTime::<Utc>::from_timestamp_millis(now_ms + CN_OFFSET_MS)?;
    let date = shifted.format("%Y-%m-%d").to_string();
    Some((date, shifted.hour() * 60 + shifted.minute()))
}

/// 当天的错开分钟数（1~10）。用日期做种子：同一天算出来是同一个值。
fn delay_minutes_for(date: &str) -> u32 {
    let mut hash: u64 = 0;
    for byte in date.bytes() {
        hash = (hash * 31 + u64::from(byte)) % 100_000;
    }
    1 + (hash % u64::from(MAX_DELAY_MINUTES)) as u32
}

/// 这一分钟该不该发请求。
fn should_fire(now_ms: i64) -> bool {
    match beijing_clock(now_ms) {
        Some((date, minutes)) => minutes >= CHECKIN_START_MINUTE + delay_minutes_for(&date),
        None => false,
    }
}

/// `baseUrl` 形如 `https://copilot.tencent.com/v2`，计量接口在根上。
fn endpoint_of(base_url: &str) -> String {
    let trimmed = base_url.trim();
    let trimmed = trimmed.trim_end_matches('/');
    match trimmed.strip_suffix("/v2") {
        Some(root) => root.to_string(),
        None => trimmed.to_string(),
    }
}

fn host_of(url: &str) -> String {
    let without_scheme = url.split("://").nth(1).unwrap_or(url);
    without_scheme.split('/').next().unwrap_or("").to_string()
}

fn num(value: Option<&JsonValue>) -> Option<f64> {
    let parsed = match value? {
        JsonValue::Number(n) => n.as_f64(),
        JsonValue::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    (parsed.is_finite() && parsed > 0.0).then_some(parsed)
}

fn text<'a>(value: Option<&'a JsonValue>) -> &'a str {
    value.and_then(|v| v.as_str()).unwrap_or("")
}

/// 解析到期时刻，口径与渲染端 `workbuddy-signin.ts::resolveExpiresAt` 一致：
/// 先认绝对时刻 `expiresAt`（秒或毫秒），再认相对秒 `expiresIn` / `expires_in` / `expires`。
fn expires_at_of(source: &JsonValue, now_ms: i64, fallback: Option<i64>) -> Option<i64> {
    if let Some(absolute) = num(source.get("expiresAt")) {
        let millis = if absolute < 1e12 { absolute * 1000.0 } else { absolute };
        return Some(millis as i64);
    }
    for key in ["expiresIn", "expires_in", "expires"] {
        if let Some(relative) = num(source.get(key)) {
            return Some(now_ms + (relative * 1000.0) as i64);
        }
    }
    fallback
}

/// 没写 `expiresAt` 的当长期有效，不去动它（与原来一致）。
fn token_stale(expires_at: Option<i64>, now_ms: i64) -> bool {
    matches!(expires_at, Some(at) if at > 0 && now_ms >= at - REFRESH_AHEAD_MS)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CheckinOutcome {
    Claimed,
    Already,
    Failed,
}

fn classify_checkin(ok: bool, code: i64) -> CheckinOutcome {
    if code == CODE_ALREADY {
        return CheckinOutcome::Already;
    }
    if ok && code == 0 {
        return CheckinOutcome::Claimed;
    }
    CheckinOutcome::Failed
}

/// 只挑真正要签的：内置 workbuddy 两个 build、有 accessToken、开关没被显式关掉。
///
/// 默认开（只认显式 `false`）是 2026-10-23 定下的口径，沿用不改 —— 界面上那个
/// 开关本来就是「缺字段显示为开」，两边口径必须一致。
fn pick_checkin_providers(store: &JsonValue) -> Vec<JsonValue> {
    let Some(JsonValue::Array(providers)) = store
        .get("state")
        .and_then(|state| state.get("providers"))
    else {
        return Vec::new();
    };
    providers
        .iter()
        .filter(|provider| {
            let builtin = text(provider.get("builtinId")).trim();
            if !CHECKIN_BUILTIN_IDS.contains(&builtin) {
                return false;
            }
            let oauth = provider.get("oauth");
            if text(oauth.and_then(|o| o.get("accessToken"))).is_empty() {
                return false;
            }
            oauth.and_then(|o| o.get("autoCheckin")).and_then(|v| v.as_bool()) != Some(false)
        })
        .cloned()
        .collect()
}

// ───────────────────────── 状态文件 ─────────────────────────

fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE_NAME)
}

fn read_last_attempt(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(state_path(data_dir)).ok()?;
    let value: JsonValue = serde_json::from_str(&raw).ok()?;
    let date = text(value.get("lastAttemptDate")).trim().to_string();
    (!date.is_empty()).then_some(date)
}

/// 先写临时文件再改名 —— 半截文件会让「今天签过没」永远判错。
fn write_last_attempt(data_dir: &Path, date: &str) -> std::io::Result<()> {
    let target = state_path(data_dir);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = target.with_extension(format!("{}.tmp", std::process::id()));
    let body = json!({ "lastAttemptDate": date });
    std::fs::write(&temporary, format!("{}\n", serde_json::to_string_pretty(&body)?))?;
    std::fs::rename(&temporary, &target)
}

// ───────────────────────── HTTP ─────────────────────────

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("构造 HTTP 客户端失败: {e}"))
}

/// 签到请求头。`enterpriseId` 非空时两个 id 头都要带（服务端两个都查）。
fn checkin_headers(provider: &JsonValue, access_token: &str) -> Vec<(&'static str, String)> {
    let oauth = provider.get("oauth");
    let domain = {
        let raw = text(oauth.and_then(|o| o.get("domain")));
        if raw.is_empty() {
            host_of(text(provider.get("baseUrl")))
        } else {
            raw.to_string()
        }
    };
    let mut headers = vec![
        ("Accept", "application/json".to_string()),
        ("User-Agent", USER_AGENT.to_string()),
        ("Authorization", format!("Bearer {access_token}")),
        ("X-User-Id", text(oauth.and_then(|o| o.get("uid"))).to_string()),
        ("X-Domain", domain),
        ("X-Product", "SaaS".to_string()),
        ("X-IDE-Type", "WorkBuddy".to_string()),
    ];
    let enterprise = text(oauth.and_then(|o| o.get("enterpriseId"))).trim().to_string();
    if !enterprise.is_empty() {
        headers.push(("X-Enterprise-Id", enterprise.clone()));
        headers.push(("X-Tenant-Id", enterprise));
    }
    headers
}

/// 把续期结果写回该 provider 的文件 —— **只 patch `oauth`**。
///
/// 原仓 `review_report.md` 第 48 条点名过相反的做法：整块回写 `oauth` 会用旧
/// token 覆盖新 token，用户被动掉登录。这里只动 oauth 里那三个字段。
fn persist_tokens(
    data_dir: &Path,
    provider: &JsonValue,
    access_token: &str,
    refresh_token: &str,
    expires_at: Option<i64>,
) -> Result<(), String> {
    let id = provider
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "provider 缺少 id".to_string())?;
    let path = provider_file(data_dir, &id);
    let mut record =
        read_provider_file(&path, Some(&id)).ok_or_else(|| format!("读不到服务商文件: {}", path.display()))?;
    let Some(object) = record.as_object_mut() else {
        return Err("服务商文件不是对象".into());
    };
    let oauth = object
        .entry("oauth".to_string())
        .or_insert_with(|| json!({}));
    let Some(oauth) = oauth.as_object_mut() else {
        return Err("服务商 oauth 不是对象".into());
    };
    oauth.insert("accessToken".into(), json!(access_token));
    oauth.insert("refreshToken".into(), json!(refresh_token));
    if let Some(at) = expires_at {
        oauth.insert("expiresAt".into(), json!(at));
    }
    let body = serde_json::to_string_pretty(&record).map_err(|e| format!("序列化服务商失败: {e}"))?;
    std::fs::write(&path, body).map_err(|e| format!("写服务商失败: {e}"))
}

/// 签到前把过夜的 token 续上；不需要续就原样返回当前 token。
async fn renew_token_if_stale(
    http: &reqwest::Client,
    data_dir: &Path,
    provider: &JsonValue,
    now: i64,
) -> Result<String, String> {
    let oauth = provider.get("oauth").cloned().unwrap_or(JsonValue::Null);
    let current = text(oauth.get("accessToken")).to_string();
    let expires_at = oauth.get("expiresAt").and_then(|v| v.as_i64());
    if !token_stale(expires_at, now) {
        return Ok(current);
    }

    let base = text(provider.get("baseUrl")).trim().trim_end_matches('/').to_string();
    let refresh = text(oauth.get("refreshToken")).to_string();
    if base.is_empty() || refresh.is_empty() {
        return Ok(current);
    }

    let mut request = http
        .post(format!("{base}{REFRESH_PATH}"))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .header("X-Refresh-Token", &refresh)
        .header("X-Auth-Refresh-Source", "plugin")
        .header("X-Domain", {
            let raw = text(oauth.get("domain"));
            if raw.is_empty() {
                host_of(&base)
            } else {
                raw.to_string()
            }
        })
        .body("{}");
    let enterprise = text(oauth.get("enterpriseId")).trim().to_string();
    if !enterprise.is_empty() {
        request = request
            .header("X-Enterprise-Id", &enterprise)
            .header("X-Tenant-Id", &enterprise);
    }

    let response = request
        .send()
        .await
        .map_err(|e| format!("续期请求失败: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("续期失败: HTTP {}", response.status().as_u16()));
    }
    let envelope = response
        .json::<JsonValue>()
        .await
        .map_err(|e| format!("续期响应不是 JSON: {e}"))?;
    let next = text(envelope.get("accessToken")).to_string();
    if next.is_empty() {
        return Err("续期响应里没有 accessToken".into());
    }
    let next_refresh = {
        let raw = text(envelope.get("refreshToken"));
        if raw.is_empty() {
            refresh
        } else {
            raw.to_string()
        }
    };
    let next_expires = expires_at_of(&envelope, now, expires_at);

    // 回写盘：否则下一分钟的 tick 又读到旧 token，续期白做。
    if let Err(e) = persist_tokens(data_dir, provider, &next, &next_refresh, next_expires) {
        log::log_from(SCOPE, &format!("续期成功但写盘失败: {e}"));
    }
    Ok(next)
}

async fn press_checkin(
    http: &reqwest::Client,
    provider: &JsonValue,
    access_token: &str,
) -> Result<CheckinOutcome, String> {
    let endpoint = endpoint_of(text(provider.get("baseUrl")));
    if endpoint.is_empty() {
        return Err("baseUrl 为空".into());
    }

    let mut request = http
        .post(format!("{endpoint}{PRESS_PATH}"))
        .header("Content-Type", "application/json");
    for (name, value) in checkin_headers(provider, access_token) {
        request = request.header(name, value);
    }

    let response = request
        .body("{}")
        .send()
        .await
        .map_err(|e| format!("签到请求失败: {e}"))?;
    let status_ok = response.status().is_success();
    let status = response.status().as_u16();
    // 非 JSON 就看状态码 —— 与原来一致。
    let envelope = response.json::<JsonValue>().await.unwrap_or_else(|_| json!({}));
    let code = envelope
        .get("code")
        .and_then(|v| match v {
            JsonValue::Number(n) => n.as_i64(),
            JsonValue::String(s) => s.trim().parse::<i64>().ok(),
            _ => None,
        })
        .unwrap_or(0);
    let outcome = classify_checkin(status_ok, code);
    match outcome {
        CheckinOutcome::Failed => {
            let message = text(envelope.get("msg")).trim().to_string();
            Err(if message.is_empty() {
                format!("HTTP {status} code={code}")
            } else {
                format!("HTTP {status} code={code}: {message}")
            })
        }
        other => Ok(other),
    }
}

// ───────────────────────── 一轮 ─────────────────────────

/// 走一轮判断。纯 I/O，时钟从 `now_ms()` 取 —— 单测只喂纯函数。
async fn run_tick(data_dir: &Path) {
    let now = now_ms();
    if !should_fire(now) {
        return;
    }
    let Some((date, _)) = beijing_clock(now) else {
        return;
    };
    if read_last_attempt(data_dir).as_deref() == Some(date.as_str()) {
        return;
    }

    let providers = pick_checkin_providers(&read_provider_store(data_dir));
    if providers.is_empty() {
        return;
    }

    // 先落盘再请求。落盘失败就不请求 —— 否则每次 tick 都会重打一遍。
    if let Err(e) = write_last_attempt(data_dir, &date) {
        log::log_from(SCOPE, &format!("状态写盘失败，本轮不签到: {e}"));
        return;
    }

    let http = match client() {
        Ok(client) => client,
        Err(e) => {
            log::log_from(SCOPE, &e);
            return;
        }
    };

    for provider in providers {
        let name = {
            let label = text(provider.get("name")).trim();
            if label.is_empty() {
                text(provider.get("id")).to_string()
            } else {
                label.to_string()
            }
        };
        let token = match renew_token_if_stale(&http, data_dir, &provider, now).await {
            Ok(token) => token,
            Err(e) => {
                log::log_from(SCOPE, &format!("{name}: 续期失败，今天不再尝试（{e}）"));
                continue;
            }
        };
        match press_checkin(&http, &provider, &token).await {
            Ok(CheckinOutcome::Claimed) => log::log_from(SCOPE, &format!("{name}: 签到成功")),
            Ok(CheckinOutcome::Already) => log::log_from(SCOPE, &format!("{name}: 今天已经签过了")),
            Ok(CheckinOutcome::Failed) => {}
            Err(e) => log::log_from(SCOPE, &format!("{name}: 签到失败，今天不再尝试（{e}）")),
        }
    }
}

/// 装调度器：首跳立即执行（等价原来的 `whenReady` 后先判一次），之后每分钟一跳。
pub fn install(data_dir: PathBuf) {
    log::log_from(
        SCOPE,
        &format!(
            "调度器已安装：北京 08:00 后错开触发，一天一次，状态文件 {}",
            state_path(&data_dir).display()
        ),
    );
    tauri::async_runtime::spawn(async move {
        loop {
            run_tick(&data_dir).await;
            tokio::time::sleep(TICK).await;
        }
    });
}

#[cfg(test)]
mod tests;
