//! 渠道**配置层**（T-153）：`plugin:*` 里不需要运行时的那几条。
//!
//! ## 为什么只做"配置层"
//!
//! 主仓的 `plugin:*` 一共 13 条（`channel-plugin-handlers.ts`），但它们的依赖分两类：
//!
//! | 类别 | 通道 | 依赖 |
//! |---|---|---|
//! | **配置层** | `list-providers` `list` `add` `update` `remove` `settings-get` `settings-set` | 只读写 `plugins.json` / 全局设置 —— worker 侧已有 `channel/config-*`、`channel/settings-*` |
//! | **运行时层** | `start` `stop` `status` `exec` `sessions:*` `stream:*` `weixin:login-*` … | 需要长期活着的 `ChannelManager` + WebSocket 连接，只能放 sidecar |
//!
//! 所以这里先把配置层做掉：**渠道能正常显示、能改配置、能保存**。运行时要等 sidecar。
//!
//! 这不是"半成品凑数"——配置层是渲染层进入渠道面板的第一屏。原来这 7 条一条都没实现，
//! 实测 `plugin:list` 直接抛 `channel 在壳侧没有实现`，渠道面板整个打不开。补上之后
//! 面板能开、8 个 provider 能列、配置能存，剩下的"启动渠道"才是 sidecar 的事。
//!
//! ## 忠实移植，不重新设计
//!
//! `plugin:list` 在 Electron 侧不是裸读配置，而是一段**数据迁移**（去重 / 自动播种 /
//! schema 同步 / 排序），累计改了几年数据。这里逐条照搬（`channel-plugin-handlers.ts:264-374`），
//! 包括那些看着奇怪的副作用（清 `projectId`、白名单删字段）—— 它们是给老数据兜底的，
//! 少一条就会让某些用户的配置在第一次打开时被写坏。
//!
//! ## 运行时层现在怎么答
//!
//! - `plugin:status` → `"stopped"`。这是**真话**：壳里没有渠道运行时，渠道确实没在跑。
//! - `plugin:stop` → 成功。幂等：没跑的东西"停下来"本来就已经达成。
//! - `plugin:start` → 显式失败，文案指向 sidecar（T-150）。**不假装成功** ——
//!   假装成功会让用户以为渠道通了，然后在飞书上等一条永远不来的消息。

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use std::sync::Arc;

use crate::bridge::{json_to_mp, mp_to_json};
use crate::worker::Worker;

/// 内置渠道提供方描述符，逐字段对齐 `src/main/channels/channel-descriptors.ts`。
///
/// 为什么要在壳里再存一份：`plugin:list-providers` 的返回值决定渠道面板上有哪几个
/// 可选项、每个选项要填哪些字段。它纯粹是静态元数据，主仓也是常量。
/// 真正的持久化配置在 worker 的 `plugins.json`，两者不冲突。
///
/// ⚠️ 改这里必须同步改 `channel-descriptors.ts` —— 否则同一个配置项在
/// 主仓和本仓显示成两个名字（`label` 是 i18n key，渲染层按 key 取译名）。
fn providers() -> JsonValue {
    // 主仓 `channel-descriptors.ts:19-25` 的 wsRelayField
    let ws_relay = |required_note: &str| -> JsonValue {
        json!({
            "key": "wsUrl",
            "label": "channel.wsUrl",
            "type": "text",
            "required": false,
            "placeholder": "wss://your-relay-server/ws",
            "_note": required_note,
        })
    };

    // `COMMON_PLUGIN_TOOLS`（:27-36）
    let common_tools = [
        "ChannelSendImage",
        "ChannelSendFile",
        "PluginSendMessage",
        "PluginReplyMessage",
        "PluginGetGroupMessages",
        "PluginListGroups",
        "PluginSummarizeGroup",
        "PluginGetCurrentChatMessages",
    ];
    let mut feishu_tools: Vec<&str> = common_tools.to_vec();
    feishu_tools.extend([
        "FeishuSendImage",
        "FeishuSendFile",
        "FeishuListChatMembers",
        "FeishuAtMember",
        "FeishuSendUrgent",
        "FeishuBitableListApps",
        "FeishuBitableListTables",
        "FeishuBitableListFields",
        "FeishuBitableGetRecords",
        "FeishuBitableCreateRecords",
        "FeishuBitableUpdateRecords",
        "FeishuBitableDeleteRecords",
    ]);
    let mut weixin_tools: Vec<&str> = common_tools.to_vec();
    weixin_tools.extend(["WeixinSendImage", "WeixinSendFile"]);

    json!([
        {
            "type": "weixin-official",
            "displayName": "微信",
            "description": "channel.provider.weixin.desc",
            "icon": "wechat",
            "builtin": true,
            "tools": weixin_tools,
            "configSchema": [
                { "key": "baseUrl", "label": "channel.weixin.baseUrl", "type": "text", "required": false, "placeholder": "https://ilinkai.weixin.qq.com" },
                { "key": "routeTag", "label": "channel.weixin.routeTag", "type": "text", "required": false, "placeholder": "channel.weixin.routeTagPlaceholder" },
                { "key": "token", "label": "channel.weixin.token", "type": "secret", "required": false },
                { "key": "accountId", "label": "channel.weixin.accountId", "type": "text", "required": false },
                { "key": "userId", "label": "channel.weixin.userId", "type": "text", "required": false }
            ]
        },
        {
            "type": "feishu-bot",
            "displayName": "飞书",
            "description": "channel.provider.feishu.desc",
            "icon": "feishu",
            "builtin": true,
            "tools": feishu_tools,
            "configSchema": [
                { "key": "appId", "label": "channel.feishu.appId", "type": "text", "required": true, "placeholder": "cli_xxxxx" },
                { "key": "appSecret", "label": "channel.feishu.appSecret", "type": "secret", "required": true }
            ]
        },
        {
            "type": "qq-bot",
            "displayName": "QQ 机器人",
            "description": "channel.provider.qq.desc",
            "icon": "qq",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "appId", "label": "channel.qq.appId", "type": "text", "required": true },
                { "key": "clientSecret", "label": "channel.qq.clientSecret", "type": "secret", "required": true },
                { "key": "useSandbox", "label": "channel.qq.useSandbox", "type": "text", "placeholder": "true / false" },
                { "key": "markdownSupport", "label": "channel.qq.markdownSupport", "type": "text", "placeholder": "true / false" }
            ]
        },
        {
            "type": "dingtalk-bot",
            "displayName": "钉钉",
            "description": "channel.provider.dingtalk.desc",
            "icon": "dingtalk",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "appKey", "label": "channel.dingtalk.appKey", "type": "text", "required": true },
                { "key": "appSecret", "label": "channel.dingtalk.appSecret", "type": "secret", "required": true },
                { "key": "cardTemplateId", "label": "channel.dingtalk.cardTemplateId", "type": "text", "required": false, "placeholder": "channel.dingtalk.cardTemplateIdPlaceholder" }
            ]
        },
        {
            "type": "wecom-bot",
            "displayName": "企业微信",
            "description": "channel.provider.wecom.desc",
            "icon": "wecom",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "corpId", "label": "channel.wecom.corpId", "type": "text", "required": true },
                { "key": "secret", "label": "channel.wecom.secret", "type": "secret", "required": true },
                { "key": "agentId", "label": "channel.wecom.agentId", "type": "text", "required": true },
                ws_relay("wecom 走 WS relay"),
            ]
        },
        {
            "type": "telegram-bot",
            "displayName": "Telegram",
            "description": "channel.provider.telegram.desc",
            "icon": "telegram",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "botToken", "label": "channel.telegram.botToken", "type": "secret", "required": true },
                ws_relay("telegram 走 WS relay"),
            ]
        },
        {
            "type": "discord-bot",
            "displayName": "Discord",
            "description": "channel.provider.discord.desc",
            "icon": "discord",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "botToken", "label": "channel.discord.botToken", "type": "secret", "required": true }
            ]
        },
        {
            "type": "whatsapp-bot",
            "displayName": "WhatsApp",
            "description": "channel.provider.whatsapp.desc",
            "icon": "whatsapp",
            "builtin": true,
            "tools": common_tools,
            "configSchema": [
                { "key": "phoneNumberId", "label": "channel.whatsapp.phoneNumberId", "type": "text", "required": true },
                { "key": "accessToken", "label": "channel.whatsapp.accessToken", "type": "secret", "required": true },
                ws_relay("whatsapp 走 WS relay"),
            ]
        }
    ])
}

/// 微信的默认服务端地址，主仓 `weixin-login.ts` 里同名常量。
const DEFAULT_WEIXIN_BASE_URL: &str = "https://ilinkai.weixin.qq.com";

/// 实例允许保留的字段。老数据里带上来的其它键会在 `plugin:list` 里被删掉 ——
/// 这是主仓的既有行为（`channel-plugin-handlers.ts:349-359`），不是这里加的。
const INSTANCE_KEYS: [&str; 10] = [
    "id",
    "type",
    "name",
    "enabled",
    "builtin",
    "config",
    "createdAt",
    "projectId",
    "providerId",
    "model",
];

/// 生成一个 nanoid 风格的 21 字符 id。
///
/// 不引 `rand` / `nanoid` crate：渠道 id 只是本地 `plugins.json` 里的键，
/// 作用域是单机单文件，不需要密码学强度。用「时间 + 进程内计数 + 地址熵」
/// 混合后映射到 URL-safe 字符表，冲突概率远低于实际可能新建的实例数（个位数）。
fn new_instance_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    // 让两次相邻调用即使在同一纳秒也落不到同一个种子
    let mut state = nanos
        ^ (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15))
        ^ ((std::process::id() as u64) << 32);

    let mut out = String::with_capacity(21);
    for _ in 0..21 {
        // xorshift64*
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        let v = state.wrapping_mul(0x2545_F491_4F6C_DD1D);
        out.push(ALPHABET[(v % ALPHABET.len() as u64) as usize] as char);
    }
    out
}

/// 从 JSON 里取某个 provider 的描述符。
fn descriptor_of(provider_type: &str) -> Option<JsonValue> {
    providers()
        .as_array()?
        .iter()
        .find(|d| d.get("type").and_then(JsonValue::as_str) == Some(provider_type))
        .cloned()
}

/// `plugin:list-providers`
fn list_providers() -> JsonValue {
    providers()
}

/// `plugin:list` —— 读配置 + 迁移（逐条对齐主仓 `channel-plugin-handlers.ts:264-374`）。
///
/// 返回值是迁移**之后**的实例数组；发生过迁移就写回，让下次读到的直接是新形态。
async fn list(worker: &Arc<Worker>) -> Result<JsonValue, String> {
    let raw = worker
        .request("channel/config-list", MpValue::Map(vec![]), None)
        .await?;
    let raw_json = mp_to_json(&raw);

    // 读失败时宁可空着也不要瞎播种 —— 空数组会让下面「自动播种」把 8 个 provider
    // 全建一遍并写回，等于把用户原有配置覆盖掉。
    let mut plugins: Vec<JsonValue> = match raw_json {
        JsonValue::Array(items) => items,
        JsonValue::Object(ref obj) if obj.contains_key("error") => {
            return Err(format!(
                "读渠道配置失败：{}",
                obj.get("error").cloned().unwrap_or(JsonValue::Null)
            ))
        }
        JsonValue::Null => Vec::new(),
        _ => Vec::new(),
    };

    let mut changed = false;

    // ① 去重：每种 type 只留一个，优先 projectId 为 null 的（全局实例）。
    //    老 OpenCowork 数据里有按项目分的实例，那些应该被删掉。
    plugins.sort_by(|a, b| {
        let a_has = a.get("projectId").map(|v| !v.is_null()).unwrap_or(false);
        let b_has = b.get("projectId").map(|v| !v.is_null()).unwrap_or(false);
        match (a_has, b_has) {
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            _ => std::cmp::Ordering::Equal,
        }
    });
    {
        let mut seen: Vec<String> = Vec::new();
        let before = plugins.len();
        plugins.retain(|p| {
            let ty = p.get("type").and_then(JsonValue::as_str).unwrap_or("").to_string();
            if seen.contains(&ty) {
                false
            } else {
                seen.push(ty);
                true
            }
        });
        if plugins.len() != before {
            changed = true;
        }
    }

    // ② 自动播种 + 迁移：每个 provider 恰好一个全局实例。
    let all_providers = providers();
    for descriptor in all_providers.as_array().cloned().unwrap_or_default() {
        let ty = descriptor.get("type").and_then(JsonValue::as_str).unwrap_or("");
        let existing_idx = plugins
            .iter()
            .position(|p| p.get("type").and_then(JsonValue::as_str) == Some(ty));

        match existing_idx {
            None => {
                let mut config = JsonMap::new();
                if let Some(fields) = descriptor.get("configSchema").and_then(JsonValue::as_array) {
                    for field in fields {
                        let key = field.get("key").and_then(JsonValue::as_str).unwrap_or("");
                        let default = if ty == "weixin-official" && key == "baseUrl" {
                            DEFAULT_WEIXIN_BASE_URL
                        } else {
                            ""
                        };
                        config.insert(key.to_string(), json!(default));
                    }
                }
                plugins.push(json!({
                    "id": new_instance_id(),
                    "type": ty,
                    "name": descriptor.get("displayName").cloned().unwrap_or(json!(ty)),
                    "enabled": false,
                    "builtin": true,
                    "config": JsonValue::Object(config),
                    "createdAt": std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0),
                    "projectId": JsonValue::Null,
                }));
                changed = true;
            }
            Some(idx) => {
                let display_name = descriptor
                    .get("displayName")
                    .cloned()
                    .unwrap_or(json!(ty));
                if let Some(obj) = plugins[idx].as_object_mut() {
                    // 迁移：全局模式，清掉 projectId
                    if obj.get("projectId").map(|v| !v.is_null()).unwrap_or(false) {
                        obj.insert("projectId".into(), JsonValue::Null);
                        changed = true;
                    }
                    if obj.get("builtin").and_then(JsonValue::as_bool) != Some(true) {
                        obj.insert("builtin".into(), json!(true));
                        changed = true;
                    }
                    if obj.get("name") != Some(&display_name) {
                        obj.insert("name".into(), display_name);
                        changed = true;
                    }
                }
            }
        }
    }

    // ③ schema 同步：补缺失 key、清废弃 key、删白名单外字段。
    for plugin in plugins.iter_mut() {
        let ty = plugin
            .get("type")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string();
        let Some(descriptor) = descriptor_of(&ty) else {
            continue;
        };
        let Some(schema_fields) = descriptor.get("configSchema").and_then(JsonValue::as_array) else {
            continue;
        };
        let schema_keys: Vec<String> = schema_fields
            .iter()
            .filter_map(|f| f.get("key").and_then(JsonValue::as_str).map(str::to_string))
            .collect();

        let Some(obj) = plugin.as_object_mut() else {
            continue;
        };

        // config 必须存在且是对象，否则下面没法补默认值
        if !obj.get("config").map(JsonValue::is_object).unwrap_or(false) {
            obj.insert("config".into(), JsonValue::Object(JsonMap::new()));
            changed = true;
        }
        if let Some(config) = obj.get_mut("config").and_then(JsonValue::as_object_mut) {
            for field in schema_fields {
                let key = field.get("key").and_then(JsonValue::as_str).unwrap_or("");
                if !config.contains_key(key) {
                    let value = if ty == "weixin-official" && key == "baseUrl" {
                        json!(DEFAULT_WEIXIN_BASE_URL)
                    } else {
                        json!("")
                    };
                    config.insert(key.to_string(), value);
                    changed = true;
                }
            }
            if ty == "weixin-official" {
                let empty = config
                    .get("baseUrl")
                    .and_then(JsonValue::as_str)
                    .map(str::is_empty)
                    .unwrap_or(true);
                if empty {
                    config.insert("baseUrl".into(), json!(DEFAULT_WEIXIN_BASE_URL));
                    changed = true;
                }
            }
            let stale: Vec<String> = config
                .keys()
                .filter(|k| !schema_keys.iter().any(|s| s == *k))
                .cloned()
                .collect();
            for key in stale {
                config.remove(&key);
                changed = true;
            }
        }

        let extra: Vec<String> = obj
            .keys()
            .filter(|k| !INSTANCE_KEYS.contains(&k.as_str()))
            .cloned()
            .collect();
        for key in extra {
            obj.remove(&key);
            changed = true;
        }
    }

    // ④ 按 providers 声明顺序排 —— 面板上的顺序就是这里定的。
    let order: Vec<String> = all_providers
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|d| d.get("type").and_then(JsonValue::as_str).map(str::to_string))
        .collect();
    plugins.sort_by_key(|p| {
        let ty = p.get("type").and_then(JsonValue::as_str).unwrap_or("");
        order
            .iter()
            .position(|t| t == ty)
            .map(|i| i as i64)
            .unwrap_or(i64::MAX)
    });

    // ⑤ 有迁移就写回。写失败不该让整个列表读不出来 —— 返回数据 + 记日志，
    //    下次打开会再试一次（迁移是幂等的）。
    if changed {
        let payload = json_to_mp(&JsonValue::Array(plugins.clone()));
        match worker.request("channel/config-write", payload, None).await {
            Ok(_) => {}
            Err(error) => crate::worker::log_line(&format!(
                "渠道配置迁移写回失败（下次打开会重试）：{error}"
            )),
        }
    }

    Ok(JsonValue::Array(plugins))
}

/// `plugin:add` —— 追加一条实例（主仓不校验重复，这里照旧）。
async fn add(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let result = worker.request("channel/config-add", args.clone(), None).await?;
    Ok(normalize_mutation(&result))
}

/// `plugin:update` —— `{ id, patch }` 合并。
async fn update(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let result = worker.request("channel/config-update", args.clone(), None).await?;
    Ok(normalize_mutation(&result))
}

/// `plugin:remove` —— 内置实例不许删（主仓 `:422-425`）。
///
/// 参数是**裸字符串 id**，不是 `{ id }`。worker 的 `ReadId` 两种都认，
/// 但这里必须原样透传 —— 包成 `{value:...}` 就会被当成无效 id（T-151 的坑）。
async fn remove(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let id = match args {
        MpValue::String(s) => s.as_str().unwrap_or("").to_string(),
        MpValue::Map(_) => match mp_to_json(args) {
            JsonValue::Object(map) => map
                .get("id")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string(),
            _ => String::new(),
        },
        _ => String::new(),
    };

    if id.is_empty() {
        return Ok(json!({ "success": false, "error": "Invalid channel plugin id" }));
    }

    // 先查 builtin：内置项不许删，且**不落库**。
    let list_result = worker
        .request("channel/config-list", MpValue::Map(vec![]), None)
        .await?;
    let target_is_builtin = mp_to_json(&list_result)
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .find(|p| p.get("id").and_then(JsonValue::as_str) == Some(id.as_str()))
                .map(|p| {
                    p.get("builtin")
                        .and_then(JsonValue::as_bool)
                        .unwrap_or(false)
                })
        })
        .unwrap_or(false);

    if target_is_builtin {
        return Ok(json!({ "success": false, "error": "Built-in plugins cannot be removed" }));
    }

    let result = worker
        .request("channel/config-remove", MpValue::String(id.as_str().into()), None)
        .await?;
    Ok(normalize_mutation(&result))
}

/// `plugin:settings-get` —— 全局渠道设置（worker 权威）。
async fn settings_get(worker: &Arc<Worker>) -> Result<JsonValue, String> {
    let result = worker
        .request("channel/settings-read", MpValue::Map(vec![]), None)
        .await?;
    Ok(mp_to_json(&result))
}

/// `plugin:settings-set` —— 整对象写入。
///
/// 返回值要包成 `{ settings }`：渲染层 `channel-store.ts:153-158` 读的是
/// `result.settings`，也靠 `result.error` 判失败。worker 的
/// `channel/settings-write` 回的是 `{ success, error? }`，形状对不上，
/// 所以这里必须重新组装 —— 而不是原样透传。
async fn settings_set(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let result = worker
        .request("channel/settings-write", args.clone(), None)
        .await?;
    let value = mp_to_json(&result);

    if let Some(error) = value.get("error").and_then(JsonValue::as_str) {
        if !error.is_empty() {
            return Ok(json!({ "error": error }));
        }
    }
    if value.get("success").and_then(JsonValue::as_bool) == Some(false) {
        return Ok(json!({ "error": "写入全局渠道设置失败" }));
    }

    // 写入成功后重新读一遍返回值，保证渲染层拿到的是**落库后**的真值。
    let read_back = worker
        .request("channel/settings-read", MpValue::Map(vec![]), None)
        .await?;
    Ok(json!({ "settings": mp_to_json(&read_back) }))
}

/// worker 的 CRUD 统一回 `{ success, error? }`，原样透出去即可。
fn normalize_mutation(result: &MpValue) -> JsonValue {
    let value = mp_to_json(result);
    if value.is_object() {
        value
    } else {
        json!({ "success": true })
    }
}

/// 分发入口。返回 `Some` 表示这条通道归本模块管。
pub async fn handle(
    worker: &Arc<Worker>,
    sidecar: &crate::sidecar::Slot,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "plugin:list-providers" => Some(Ok(list_providers())),
        "plugin:list" => Some(list(worker).await),
        "plugin:add" => Some(add(worker, args).await),
        "plugin:update" => Some(update(worker, args).await),
        "plugin:remove" => Some(remove(worker, args).await),
        "plugin:settings-get" => Some(settings_get(worker).await),
        "plugin:settings-set" => Some(settings_set(worker, args).await),

        // ── 运行时层：经 sidecar ──
        //
        // 这三条必须问 sidecar 而不是壳自己答 —— 只有那个进程知道渠道到底连没连上。
        // **但 sidecar 没起来时不能替它起**：`plugin:status` 是界面打开就调的
        // （`channel-store.ts` 的轮询），替它拉起等于「看一眼就常驻一个 Node 进程」，
        // 懒启动就白做了。没起来 ⇒ 渠道必然没在跑 ⇒ `"stopped"` 是事实不是占位。
        "plugin:status" => Some(runtime_status(sidecar, args).await),
        "plugin:stop" => Some(runtime_stop(sidecar, args).await),
        // 启动做不到 —— 显式失败，并告诉用户卡在哪。
        // **这一步不能假装成功**：sidecar 的骨架只做登记、不建长连接，
        // 回 success 会让人在飞书上干等一条永远不来的消息，比报错糟得多。
        // 步骤 3 把真正的 `ChannelManager` 接进 sidecar 之后，这里改成
        // `sidecar.invoke("plugin/start", ...)`。
        "plugin:start" => Some(Ok(json!({
            "success": false,
            "error": "渠道运行时尚未接入 sidecar（T-150 步骤 3），当前只能配置不能启动"
        }))),

        _ => None,
    }
}

/// `plugin:status` —— sidecar 活着就问它，没活着就是 `"stopped"`。
async fn runtime_status(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {
    let id = crate::bridge::mp_to_json(args);
    let id = id
        .get("id")
        .or_else(|| id.get("value"))
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_string();

    let Some(live) = sidecar.current().await else {
        return Ok(json!("stopped"));
    };

    let params = MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]);
    match live.invoke("plugin/status", params).await {
        Ok(value) => Ok(mp_to_json(&value)),
        // sidecar 应答失败时不能把 "stopped" 当结论糊上去 ——
        // 那会让人以为渠道自己停了，实际是运行时进程出了问题。
        Err(error) => Err(format!("查渠道状态失败（sidecar）：{error}")),
    }
}

/// `plugin:stop` —— 幂等。sidecar 没起来时「停下来」已经成立，直接成功。
async fn runtime_stop(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {
    let Some(live) = sidecar.current().await else {
        return Ok(json!({ "success": true }));
    };

    let value = crate::bridge::mp_to_json(args);
    let id = value
        .get("id")
        .or_else(|| value.get("value"))
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_string();

    let params = MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]);
    match live.invoke("plugin/stop", params).await {
        Ok(result) => Ok(normalize_mutation(&result)),
        Err(error) => Err(format!("停止渠道失败（sidecar）：{error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn providers_cover_all_eight_types() {
        let list = providers();
        let types: Vec<&str> = list
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d.get("type").and_then(JsonValue::as_str))
            .collect();
        assert_eq!(types.len(), 8, "provider 数量必须与主仓一致");
        for expected in [
            "weixin-official",
            "feishu-bot",
            "qq-bot",
            "dingtalk-bot",
            "wecom-bot",
            "telegram-bot",
            "discord-bot",
            "whatsapp-bot",
        ] {
            assert!(types.contains(&expected), "缺少 provider：{expected}");
        }
    }

    #[test]
    fn every_provider_has_schema_fields() {
        for descriptor in providers().as_array().unwrap() {
            let ty = descriptor.get("type").and_then(JsonValue::as_str).unwrap();
            let schema = descriptor
                .get("configSchema")
                .and_then(JsonValue::as_array)
                .unwrap_or_else(|| panic!("{ty} 没有 configSchema"));
            assert!(!schema.is_empty(), "{ty} 的 configSchema 不能为空");
            for field in schema {
                assert!(
                    field.get("key").and_then(JsonValue::as_str).is_some(),
                    "{ty} 的 schema 字段缺 key"
                );
            }
        }
    }

    #[test]
    fn new_instance_id_is_21_url_safe_chars() {
        for _ in 0..50 {
            let id = new_instance_id();
            assert_eq!(id.len(), 21);
            assert!(id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        }
    }

    #[test]
    fn new_instance_id_does_not_repeat() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..200 {
            assert!(seen.insert(new_instance_id()), "生成重复 id");
        }
    }

    #[test]
    fn weixin_default_base_url_matches_main_repo() {
        // 主仓 `weixin-login.ts` 的 DEFAULT_WEIXIN_BASE_URL
        assert_eq!(DEFAULT_WEIXIN_BASE_URL, "https://ilinkai.weixin.qq.com");
    }
}
