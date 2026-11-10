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

    // ⓪ 剔除结构无效的条目（T-167）。
    //
    // 曾经的漏洞在 ①：去重按 `type` 判定，而空对象 `{}` 的 `type` 取出来是 `""`，
    // 「第一次出现」于是被当成合法条目留下 —— 之后 ②③ 都因为 `descriptor_of("")`
    // 是 None 而 continue，脏数据永远出不去。
    //
    // 表现不是报错，是**界面整页崩**：渲染层 `channel.name.charAt(0)` 拿到 undefined。
    // 一条 `{}` 就能把设置页连同整个应用拖进 ErrorBoundary，只能重启。
    //
    // 判据刻意只要两件：是对象、且 `type` 是非空字符串。`id` 缺失的老数据还有救
    // （下面插播/迁移会补），但**没有 type 就无从判断它属于哪个 provider**，留着只会一直炸。
    {
        let before = plugins.len();
        plugins.retain(|p| {
            p.as_object()
                .and_then(|o| o.get("type"))
                .and_then(JsonValue::as_str)
                .map(|s| !s.is_empty())
                .unwrap_or(false)
        });
        if plugins.len() != before {
            changed = true;
        }
    }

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

// ───────────────────────── 事件推送 ─────────────────────────

// 往渲染层推事件的实现在 `events::emit_to_renderer`。曾经这里有一份
// 一模一样的副本，但没有任何调用点 —— sidecar 推的事件到了 `sidecar.rs`
// 就只落一行日志。同样的逻辑只该有一份，放在负责事件名单的模块里。

/// 分发入口。返回 `Some` 表示这条通道归本模块管。
///
/// `app` 目前不参与分发（渠道事件的出口在 `sidecar.rs` 的读帧循环里，
/// 那边拿 `AppHandle` 更自然）。保留参数是因为 `plugin:start` 之后要推
/// `sidecar:lifecycle`，那属于渠道自己的推送，不该绕到 sidecar 模块去。
/// 在那之前用 `_app` 命名，免得编译器天天报 unused。
pub async fn handle(
    _app: &tauri::AppHandle,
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
        // 这几条必须问 sidecar 而不是壳自己答 —— 只有那个进程知道渠道到底连没连上。
        // **但 sidecar 没起来时不能替它起**：`plugin:status` 是界面打开就调的
        // （`channel-store.ts` 的轮询），替它拉起等于「看一眼就常驻一个 Node 进程」，
        // 懒启动就白做了。没起来 ⇒ 渠道必然没在跑 ⇒ `"stopped"` 是事实不是占位。
        "plugin:status" => Some(runtime_status(sidecar, args).await),
        "plugin:stop" => Some(runtime_stop(sidecar, args).await),
        // 启动必须**真的**去连。这一步不能假装成功 —— 回 success 会让人在
        // 飞书上干等一条永远不来的消息，比报错糟得多。
        //
        // 所以：拉起 sidecar（懒启动），把 `plugin/start` 交给它，
        // 凭证不对/网络不通一律如实回失败。
        "plugin:start" => Some(runtime_start(sidecar, worker, args).await),
        // `plugin:exec` —— 回复渠道消息的**唯一出口**（T-154）。
        //
        // `use-channel-auto-reply.ts:348/367`、`cron-runtime.ts:250/270`、
        // `sandbox-elevation.ts:113`、`sub-agent-approval.ts:84` 六处调它。
        // 少了这条，agent 收到消息、想好了、**回复发不出去** ——
        // 表现是「对面发了消息，agent 想了半天，对面什么也没收到」。
        //
        // 它必须拉起 sidecar：`sendMessage` 只有在 ChannelManager 活着时才有意义。
        // 这也顺带解释了为什么懒启动是可行的 —— 每一条真正干活的调用本身就
        // 意味着「我要用渠道」，闲着的界面只会调 `plugin:status`（不拉起）。
        "plugin:exec" => Some(runtime_exec(sidecar, worker, args).await),

        // 自动回复任务的完成回执（T-187）。
        //
        // 少了这条的后果很隐蔽：`use-channel-auto-reply.ts:439` 用
        // `try/catch` 把它包着，失败只落一行 `console.error`。于是
        // 队列里的 `activeChannelTasks` **永远不清空**，同一个会话的后续消息
        // 全卡在 `channelEventQueues` 里不派发 —— 表现是「第一条能回，
        // 之后再发就不理了」，而且没有任何报错。
        "plugin:session-task-complete" => Some(runtime_session_task_complete(sidecar, args).await),

        // ── 飞书扫码绑定（OAuth Device Flow，T-156）──
        //
        // `feishu-install.ts` 是纯 HTTP，sidecar 直接跑。二维码由渲染层自己画
        // （`plugin-panel-qr.tsx`），壳只做转发，不碰凭证。
        //
        // 这两条必须同进程：`startFeishuInstall` 把 `device_code` 记在模块级
        // `sessions` Map 里，`pollFeishuInstall` 再从那里取。拆到两个进程就是
        // 「扫码成功了但轮询说会话不存在」。
        "plugin:feishu:install-start" => Some(runtime_feishu_install_start(sidecar, worker, args).await),
        "plugin:feishu:install-poll" => Some(runtime_feishu_install_poll(sidecar, worker, args).await),

        // ── 微信扫码登录（T-183）──
        //
        // 与飞书的关键差别：**微信要的是长连接侧的状态**（`activeLogins` Map
        // 存在微信 provider 模块里），所以这两条必须和 `plugin/start` 同一个
        // sidecar 进程，不能分家。
        //
        // 之前这里是缺口，注释里写的理由是「微信要截 HTML 页面」。查过
        // `weixin-login.ts:142` —— `qrResponse.qrcode_img_content` 通常是**图片
        // URL**，渲染层 `<img src>` 直接能显示；只有极端形态才是 HTML，
        // 那时 sidecar 里 `normalizeQrDisplayUrl` 会走到 BrowserWindow 截图分支
        // 抛错，`runtime.mjs` 里已捕获并回退原始 URL。所以「做不到」这个判断
        // 是错的，补上。
        "plugin:weixin:login-start" => Some(runtime_weixin_login_start(sidecar, worker, args).await),
        "plugin:weixin:login-wait" => Some(runtime_weixin_login_wait(sidecar, worker, args).await),

        // ── 渠道平台特有工具（T-160 正向入口补齐，T-229）──
        //
        // 14 条：`plugin:feishu:send-image` / `send-file` / `send-mention` /
        // `send-urgent` / `list-members` / `bitable:*`（7 条）/ `download-resource`，
        // 加 `plugin:weixin:send-image` / `send-file`。
        //
        // ## 补这条之前的状态：**正向全断，反向能通**
        //
        // `is_channel_tool` 原本只在 `reverse.rs:266` 用 —— 那是 worker 里 agent
        // 工具走的反向路径。渲染层直接 invoke（比如插件面板的「发送图片」按钮）
        // 走到这里没有分支，`_ => None` 交回去让 `bridge.rs` 兜底，
        // 兜底把 `plugin:feishu:send-image` 猜成 `plugin/feishu-send-image` 发给
        // worker，worker 零注册 ⇒ 报「壳侧没有实现」。
        //
        // 所以症状很分裂：**agent 主动发图能发出去，人在界面上点发图发不出去**。
        // 探针扫出来 14 条缺口，根因就是这个不对称，不是 sidecar 没实现
        // （`runtime.mjs` 的 `CHANNEL_SPECIFIC_METHODS` 里 14 条全在）。
        //
        // ## 为什么用前缀而不是白名单
        //
        // 与 `is_channel_tool` 的理由相同：主仓往 `plugin:feishu:` 下加第 15 条时，
        // sidecar 那边补个字符串就够，壳这边不用再改一次。写死白名单的话，
        // 每次同步主仓都会漏，而漏的症状是「工具莫名失败」，不比报错好查。
        //
        // 注意 `plugin:feishu:install-*` 必须排除 —— 上面两条已有专门实现，
        // 它们要的是 `startFeishuInstall` 的模块级 `sessions` Map，
        // 当成渠道工具转发会走进 `executeFeishuChannelTool` 的 `Unknown channel method`。
        _ if is_channel_tool(channel) => {
            Some(runtime_channel_tool(sidecar, worker, channel, args).await)
        }

        _ => None,
    }
}

/// 从 `plugin:*` 的参数里取渠道 id。
///
/// **三种形态都得认**，少一种就是一种静默失效（T-150 步骤 3 踩过）：
///
/// | 来源 | 参数形态 | 例子 |
/// |---|---|---|
/// | 渲染层 `invoke(PLUGIN_START, id)` | 裸字符串 | `"LqCD5uQB9EQX…"` |
/// | 渲染层 `invoke(PLUGIN_START, { id })` | 对象 | `{ "id": "…" }` |
/// | `call_worker_mp` 对标量的兜底包装 | `{ value }` | `{ "value": "…" }` |
///
/// 主仓 `registerChannelMessagePackHandler<string>('plugin:start', async (id) => …)`
/// 收的就是**裸字符串**。只判对象会让真实调用一律回「缺 id」，
/// 而且不报错、不抛异常 —— 这正是 `plugin-asset:*`（T-151）踩过的同一个坑。
fn read_id(args: &MpValue) -> Option<String> {
    if let Some(text) = args.as_str() {
        // 空串不是 id。放过去会让 `plugin:start("")` 走完整个启动流程再
        // 报「Plugin not found」—— 错误信息指向错的地方。
        return (!text.is_empty()).then(|| text.to_string());
    }
    let value = crate::bridge::mp_to_json(args);
    value
        .get("id")
        .or_else(|| value.get("value"))
        .or_else(|| value.get("pluginId"))
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 从 `plugin:exec` 的参数里取出 `(pluginId, action)`，两者都必须非空。
///
/// 单独抽出来是为了**能在拉起 sidecar 之前校验**：
/// 参数不全时 fork 一个 Node 进程去问它是纯浪费，而且报回来的错
/// （`Plugin xxx is not running`）指向错的地方 —— 真实原因是参数没给。
///
/// 单独抽出来还有第二个理由：这是唯一能脱离 sidecar 做单测的部分。
fn read_exec_target(value: &JsonValue) -> Option<(String, String)> {
    let plugin_id = value.get("pluginId").and_then(JsonValue::as_str)?.trim();
    let action = value.get("action").and_then(JsonValue::as_str)?.trim();
    if plugin_id.is_empty() || action.is_empty() {
        return None;
    }
    Some((plugin_id.to_string(), action.to_string()))
}

/// `plugin:exec` —— 渠道动作的统一入口，也是**回复消息的唯一出口**。
///
/// 参数形状（主仓 `channel-plugin-handlers.ts:485-492`）：
///
/// ```ts
/// registerChannelMessagePackHandler<{ pluginId, action, params }>('plugin:exec', …)
/// ```
///
/// `action` 取值见 `executePluginAction`：`sendMessage` / `replyMessage` /
/// `getGroupMessages` / `listGroups`。**壳不解释 action** —— 那是 sidecar 里
/// `ChannelManager` 的事。壳只负责：确认参数齐、拉起 sidecar、把结果原样带回来。
///
/// 为什么必须拉起 sidecar：`executePluginAction` 第一句就是
/// `activeChannelManager?.getService(pluginId)`，没有运行时必然拿不到 service。
/// 这跟 `plugin:status` 的取舍不同 —— status 是**看一眼**，exec 是**真要干活**。
///
/// ## 两个入口共用这一个实现（T-159）
///
/// | 入口 | 谁在调 | 参数来源 |
/// |---|---|---|
/// | 正向 `channel::handle` | 渲染层六处（`use-channel-auto-reply.ts` / `cron-runtime.ts` / …） | `bridge_invoke` 的 args |
/// | 反向 `reverse::handle_reverse_request` | worker 里的 agent 工具（`AgentRuntimePluginExecutor.cs:79`） | `agent/reverse-request` 的 params |
///
/// 共用是**刻意的**：两边各自实现一份，「发出去的内容是空串」这类形状漂移
/// 就会只在其中一条路上出现，极难查。
pub(crate) async fn runtime_exec(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = crate::bridge::mp_to_json(args);

    if read_exec_target(&value).is_none() {
        // 与主仓文案一致地用 `error` 字段回业务失败，不是抛异常 ——
        // 渲染层那六处调用都是 `.catch()` 兜底，抛异常会被记成
        // 「渠道异常」而不是「参数问题」。
        let missing = |key: &str| {
            value
                .get(key)
                .and_then(JsonValue::as_str)
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
        };
        let hint = if missing("pluginId") {
            "plugin:exec 需要 pluginId"
        } else {
            "plugin:exec 需要 action"
        };
        return Ok(json!({ "error": hint }));
    }

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => return Ok(json!({ "error": error })),
    };

    // 参数原样转发：sidecar 侧就是主仓那份 `executePluginAction`，
    // 它认 `{ pluginId, action, params }`。**不要在这里重排字段** ——
    // 一旦两边形状漂移，症状是「发出去的 content 是空串」，很难查。
    match live.invoke("plugin/exec", args.clone()).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({ "error": format!("渠道动作失败（sidecar）：{error}") })),
    }
}

/// 14 条渠道特定工具用的前缀判据（T-160）。
///
/// 这几条**不在** `plugin:exec` 的动作表里 —— `plugin:exec` 只认
/// `sendMessage` / `replyMessage` / `getGroupMessages` / `listGroups` 四个动作，
/// 而媒体发送、@提及、加急、多维表格是各平台自己的 API（主仓
/// `channel-handlers/channel-feishu-handlers.ts` 与 `channel-weixin-handlers.ts`）。
///
/// ## 为什么排除 `install-*`
///
/// `plugin:feishu:install-start` / `install-poll` 也落在这个前缀下，但它们
/// **不是**渠道工具 —— 它们要 `startFeishuInstall` 的模块级 `sessions` Map，
/// 壳侧有专门处理（见 [`runtime_feishu_install_start`]）。当成渠道工具转发
/// 会走进 `executeFeishuChannelTool` 的 `Unknown channel method` 分支。
///
/// ## 微信登录为什么不排除
///
/// `plugin:weixin:login-*` 也归 `channel::handle` 的专门分支（T-183），但这里
/// **仍然判 true** —— 反向入口（worker 里的 agent 工具）只看这一个判据，
/// 转发出去的 `plugin/weixin/login-start` 与 sidecar 方法表同名，
/// 判 false 等于把反向那条路判死。
///
/// ## 为什么用前缀而不是白名单
///
/// 主仓往 `plugin:feishu:` 下加新工具（比如将来的 `recall`）时，sidecar 侧
/// 只要在 `runtime.mjs` 的 `CHANNEL_SPECIFIC_METHODS` 补一个字符串；
/// 壳这侧**不用改**。白名单写法会让每次同步都漏一条，而漏的症状是
/// 「工具莫名失败」，不比报错好查。
pub(crate) fn is_channel_tool(method: &str) -> bool {
    (method.starts_with("plugin:feishu:") && !method.starts_with("plugin:feishu:install-"))
        || method.starts_with("plugin:weixin:")
}

/// 渠道平台特有的工具调用 —— 转发给 sidecar（T-160）。
///
/// 与 [`runtime_exec`] 的区别只在「谁解释动作」：`plugin:exec` 由 sidecar 的
/// `executePluginAction` 按 `action` 名分派；这里是**按 channel 名**分派
/// （sidecar `runtime.mjs` 把 14 个键都绑到
/// `executeChannelSpecificPluginTool`）。
///
/// 失败一律回 `{ error }`，不回 `Err` —— worker 侧
/// `AgentRuntimePluginExecutor.cs:64-79` 只判 `response.error`，
/// 抛异常会被包成「工具本身坏了」，模型会反复重试。
pub(crate) async fn runtime_channel_tool(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => return Ok(json!({ "error": error })),
    };

    // 通道名冒号 → 方法名斜杠。sidecar 方法表一律用斜杠
    // （`plugin/exec`、`plugin/feishu/install-start`），别在这里破例。
    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({
            "error": format!("{channel} 失败（sidecar）：{error}")
        })),
    }
}

/// 从 `plugin:feishu:install-poll` 的参数里取 `installId`（T-156）。
///
/// 渲染层传的是**裸字符串**（`plugin-panel-qr.tsx:235-238`）。`{ value }` /
/// `{ installId }` / `{ id }` 一并认，理由同 [`read_id`]：只认一种就是静默
/// 回「无效或已过期的安装会话」，而这句话是 sidecar 说的，看着像会话过期，
/// 实际是参数没接上。
fn read_install_id(args: &MpValue) -> Option<String> {
    if let Some(text) = args.as_str() {
        // 裸串分支也必须 trim —— 否则 `"  inst-1 "` 原样进 sidecar 的 Map 查不到，
        // 而对象分支 trim 过了，两条路径行为不一致（本函数的测试抓到过这个）。
        let trimmed = text.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    let value = crate::bridge::mp_to_json(args);
    ["installId", "id", "value"]
        .iter()
        .find_map(|key| value.get(*key).and_then(JsonValue::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// `plugin:feishu:install-start` —— 发起飞书扫码绑定（T-156）。
///
/// 失败必须回 `{ ok: false, message }`，**不能回 `{ error }`**：渲染层判的是
/// `!result.ok` 然后读 `result.message`（`plugin-panel-qr.tsx:201-203`），
/// 形状不对会退化成通用文案「获取二维码失败」，真实原因全丢。
async fn runtime_feishu_install_start(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = crate::bridge::mp_to_json(args);
    // 主仓 `startFeishuInstall(domain)` 只认 `feishu` / `lark`，其它一律按 feishu。
    let domain = match value.get("domain").and_then(JsonValue::as_str) {
        Some("lark") => "lark",
        _ => "feishu",
    };

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => return Ok(json!({ "ok": false, "message": error })),
    };

    let params = MpValue::Map(vec![(MpValue::from("domain"), MpValue::from(domain))]);
    match live.invoke("plugin/feishu/install-start", params).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({
            "ok": false,
            "message": format!("发起飞书授权失败（sidecar）：{error}")
        })),
    }
}

/// `plugin:feishu:install-poll` —— 轮询授权结果，成功时带回 `appId`/`appSecret`（T-156）。
///
/// 空 `installId` 在壳侧就拦下：`pollFeishuInstall` 拿不到会话必然回错误，
/// 不值得为它拉一个 20 MB 的 Node 进程。回的形状与 sidecar 一致
/// （`{ done, status, error }`，渲染层 `:282-287` 读这个）。
async fn runtime_feishu_install_poll(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let Some(install_id) = read_install_id(args) else {
        return Ok(json!({ "done": false, "status": "error", "error": "缺 installId" }));
    };

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => {
            return Ok(json!({ "done": false, "status": "error", "error": error }));
        }
    };

    let params = MpValue::Map(vec![(MpValue::from("installId"), MpValue::from(install_id))]);
    match live.invoke("plugin/feishu/install-poll", params).await {
        Ok(value) => Ok(mp_to_json(&value)),
        Err(error) => Ok(json!({
            "done": false,
            "status": "error",
            "error": format!("轮询飞书授权失败（sidecar）：{error}")
        })),
    }
}

/// `plugin:weixin:login-start` —— 取微信登录二维码（T-183）。
///
/// ## 参数整体透传，不要挑字段
///
/// 渲染层 `plugin-panel-qr.tsx:96-102` 传的是
/// `{ pluginId, baseUrl?, routeTag?, accountId?, force }`，主仓 handler
/// （`channel-plugin-handlers.ts:210-239`）至少吃 `accountId` / `baseUrl` /
/// `routeTag` / `force` 四个。**少透一个就是一处静默降级** —— 比如丢了
/// `accountId`，微信侧每次都会新建一个 sessionKey，扫码记录对不上。
///
/// 所以这里不学飞书那样只挑一个 `domain`，直接 `mp_to_json` 全量转发。
async fn runtime_weixin_login_start(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = crate::bridge::mp_to_json(args);

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => {
            return Ok(json!({ "ok": false, "message": error, "sessionKey": "" }));
        }
    };

    match live.invoke("plugin/weixin/login-start", args.clone()).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({
            "ok": false,
            "message": format!("获取微信二维码失败（sidecar）：{error}"),
            // 回空串而不是不回：渲染层 `result.sessionKey || ''` 虽然兜住，
            // 但显式给出能让「为什么没轮询」这件事在日志里一眼可见。
            "sessionKey": value
                .get("accountId")
                .and_then(JsonValue::as_str)
                .unwrap_or_default()
        })),
    }
}

/// `plugin:weixin:login-wait` —— 轮询扫码结果（T-183）。
///
/// 缺 `sessionKey` 在壳侧就拦下：微信侧靠它认「哪一次扫码」，空值发过去
/// 必然回「找不到会话」，白拉一个 Node 进程。回的形状与 sidecar 一致
/// （`{ connected, message }`，渲染层 `:121-125` 读这个）。
async fn runtime_weixin_login_wait(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = crate::bridge::mp_to_json(args);
    let has_session = value
        .get("sessionKey")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| !s.is_empty());
    if !has_session {
        return Ok(json!({ "connected": false, "message": "缺 sessionKey" }));
    }

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        Err(error) => {
            return Ok(json!({ "connected": false, "message": error }));
        }
    };

    match live.invoke("plugin/weixin/login-wait", args.clone()).await {
        Ok(result) => Ok(mp_to_json(&result)),
        Err(error) => Ok(json!({
            "connected": false,
            "message": format!("轮询微信登录失败（sidecar）：{error}")
        })),
    }
}

/// `plugin:status` —— sidecar 活着就问它，没活着就是 `"stopped"`。
async fn runtime_status(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {    let id = read_id(args).unwrap_or_default();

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

/// `plugin:session-task-complete` —— 自动回复任务的完成回执（T-187）。
///
/// ## 为什么这条必须在 sidecar 里答
///
/// 排队状态是 `src/host/channels/auto-reply.ts` 的**模块级 Map**
/// （`activeChannelTasks` / `channelEventQueues` / `channelTaskQueueKeys` /
/// `pendingChannelCancels`），而那份文件是在 **sidecar 进程**里被 import 的
/// （`src/sidecar/runtime.mjs:36`）—— 因为发起自动回复的
/// `handleChannelAutoReply` 就在同一个进程。壳和 worker 各自的进程里
/// 这几张 Map 都是空的，问它们只会得到「没有这个任务」。
///
/// ## 不启动 sidecar
///
/// 与 [`runtime_status`] / [`runtime_stop`] 同一个判断：sidecar 没起来
/// ⇒ 队列不存在 ⇒ 没有任何 task 处于「已派发未完成」状态 ⇒ 回执无事可做。
/// 替它拉起等于「收了条回执就常驻一个 Node 进程」，把懒启动抵消掉。
///
/// ## 为什么回 `{ success: false }` 而不是报错
///
/// 主仓语义（`channel-plugin-handlers.ts:494-497`）：
///
/// ```ts
/// registerChannelMessagePackHandler<{ taskId }>(
///   'plugin:session-task-complete',
///   async ({ taskId }) => ({ success: completeChannelAutoReplyTask(taskId) })
/// )
/// ```
///
/// `false` 是**正常返回值**（任务已完成过 / taskId 不属于本进程），不是异常。
/// 渲染层 `use-channel-auto-reply.ts:436-443` 用 `try/catch` + `console.error`
/// 包着这次调用 —— 抛异常等于让用户永远看不到原因。所以这里一律回正常结构。
async fn runtime_session_task_complete(
    sidecar: &crate::sidecar::Slot,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let task_id = read_task_id(args);

    if task_id.is_empty() {
        // 渲染层 `completeChannelTaskId` 已经 `if (!taskId) return`，
        // 真走到这里是调用方有 bug。回 `false` 而不是报错：主仓也是这么做的。
        return Ok(json!({ "success": false }));
    }

    let Some(live) = sidecar.current().await else {
        // sidecar 没起来 ⇒ 队列必然为空 ⇒ 没有任务可完成。
        // 这与主仓「taskId 未命中」是同一类结果，如实回 false。
        return Ok(json!({ "success": false }));
    };

    // T-191：回执落队列是「干活」，不是「看一眼」—— 让空闲回收的倒计时重新开始。
    // 走 `current()` 的入口只有这里需要 touch；`plugin:status` / `plugin:stop`
    // 是纯查/停，不能算活跃（否则界面轮询就永远不让回收）。
    sidecar.touch();

    let params = MpValue::Map(vec![(MpValue::from("taskId"), MpValue::from(task_id))]);
    match live.invoke("plugin/session-task-complete", params).await {
        Ok(result) => Ok(mp_to_json(&result)),
        // sidecar 应答失败要如实报 —— 不能把「进程出问题」伪装成
        // 「任务不存在」，那会让人以为回执逻辑正常但没命中。
        Err(error) => Err(format!("回执渠道任务失败（sidecar）：{error}")),
    }
}

/// 从 `plugin:session-task-complete` 的参数里取 `taskId`。
///
/// **两种形态都得认**（与 [`read_id`] 同样的理由）：
///
/// | 来源 | 参数形态 | 例子 |
/// |---|---|---|
/// | 渲染层 `invoke(PLUGIN_SESSION_TASK_COMPLETE, { taskId })` | 对象 | `{ "taskId": "…" }` |
/// | `call_worker_mp` 对标量的兜底包装 | 裸字符串 | `"…"` |
///
/// 只判对象会让真实调用一律回 `{ success: false }`，而**这个返回值是完全
/// 合法的**（它表示「任务没找到」）—— 于是症状是「回执静默地永远不生效」，
/// 比报错难查得多。这正是 `plugin-asset:*`（T-151）踩过的同一个坑。
fn read_task_id(args: &MpValue) -> String {
    if let Some(text) = args.as_str() {
        return text.trim().to_string();
    }
    crate::bridge::mp_to_json(args)
        .get("taskId")
        .and_then(JsonValue::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// `plugin:stop` —— 幂等。sidecar 没起来时「停下来」已经成立，直接成功。
async fn runtime_stop(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {    let Some(live) = sidecar.current().await else {
        return Ok(json!({ "success": true }));
    };

    let id = read_id(args).unwrap_or_default();
    let params = MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]);
    match live.invoke("plugin/stop", params).await {
        Ok(result) => Ok(normalize_mutation(&result)),
        Err(error) => Err(format!("停止渠道失败（sidecar）：{error}")),
    }
}

/// `plugin:start` —— 拉起 sidecar 并让它真连。
///
/// 与 `status` / `stop` 的关键差别：**这两条主动启动 sidecar**。
/// 理由是它们本身就是「我要用渠道」的意思 —— 用户点了启动，
/// 却因为运行时进程没起而失败，是说不通的。
async fn runtime_start(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let Some(id) = read_id(args) else {
        return Ok(json!({ "success": false, "error": "缺 id" }));
    };

    let live = match sidecar.ensure(Arc::clone(worker)).await {
        Ok(live) => live,
        // 运行时进程起不来，如实说是「装不上」而不是「配置错」
        Err(error) => return Ok(json!({ "success": false, "error": error })),
    };

    let params = MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]);
    match live.invoke("plugin/start", params).await {
        Ok(result) => Ok(normalize_mutation(&result)),
        Err(error) => Ok(json!({ "success": false, "error": format!("启动渠道失败（sidecar）：{error}") })),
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
    fn read_task_id_接受对象形态() {
        // 渲染层真实调用形状：`invoke(PLUGIN_SESSION_TASK_COMPLETE, { taskId })`
        let args = crate::bridge::json_to_mp(&json!({ "taskId": "abc-123" }));
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_接受裸字符串形态() {
        // `call_worker_mp` 对标量的兜底包装
        let args = MpValue::from("abc-123");
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_两头空白被裁掉() {
        // 带了空白的 taskId 如果原样转发，sidecar 侧 Map 查不到 ——
        // 回 `success: false`，看起来像「任务不存在」，实际是参数脏。
        let args = crate::bridge::json_to_mp(&json!({ "taskId": "  abc-123  " }));
        assert_eq!(read_task_id(&args), "abc-123");
    }

    #[test]
    fn read_task_id_缺字段或空串都回空() {
        assert_eq!(read_task_id(&MpValue::Nil), "");
        assert_eq!(read_task_id(&crate::bridge::json_to_mp(&json!({}))), "");
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": "" }))),
            ""
        );
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": "   " }))),
            ""
        );
        // 类型不对也算空 —— 别把 JSON 数字当 taskId 转发出去
        assert_eq!(
            read_task_id(&crate::bridge::json_to_mp(&json!({ "taskId": 42 }))),
            ""
        );
    }

    #[test]
    fn new_instance_id_is_21_url_safe_chars() {        for _ in 0..50 {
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

    /// 回归闸：`plugin:exec` 的两条必填参数必须在**拉起 sidecar 之前**拦下来。
    ///
    /// 放过去的后果是 fork 一个 20 MB 起的 Node 进程去问一个参数问题，
    /// 而且报回来的错是「Plugin xxx is not running」—— 指向错的地方。
    #[test]
    fn read_exec_target_requires_both_fields() {
        // 正常形态（主仓 `{ pluginId, action, params }`）
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "abc", "action": "sendMessage" })),
            Some(("abc".to_string(), "sendMessage".to_string()))
        );

        // 缺 pluginId / 缺 action / 空串 / 纯空白 —— 都必须判无
        assert_eq!(read_exec_target(&json!({ "action": "sendMessage" })), None);
        assert_eq!(read_exec_target(&json!({ "pluginId": "abc" })), None);
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "", "action": "sendMessage" })),
            None
        );
        assert_eq!(
            read_exec_target(&json!({ "pluginId": "  ", "action": "sendMessage" })),
            None
        );
        assert_eq!(read_exec_target(&json!({})), None);
        assert_eq!(read_exec_target(&JsonValue::Null), None);

        // 首尾空白要吃掉：payload 里混进空格时不该被当成另一个插件 id 去查
        assert_eq!(
            read_exec_target(&json!({ "pluginId": " abc ", "action": " listGroups " })),
            Some(("abc".to_string(), "listGroups".to_string()))
        );
    }

    /// 回归闸：`read_id` 漏掉裸字符串会让 `plugin:start/stop/status` 一律「缺 id」，
    /// 而且**不报错**（T-150 步骤 3 真实踩过）。主仓的注册签名是
    /// `registerChannelMessagePackHandler<string>('plugin:start', async (id) => …)`，
    /// 渲染层传的就是裸字符串。
    #[test]
    fn read_id_accepts_bare_string_object_and_wrapped() {
        // ① 裸字符串 —— 主仓的真实形态
        assert_eq!(
            read_id(&MpValue::from("LqCD5uQB9EQXgQKYfbT4I")).as_deref(),
            Some("LqCD5uQB9EQXgQKYfbT4I")
        );

        // ② `{ id }`
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("id"),
                MpValue::from("abc")
            )]))
            .as_deref(),
            Some("abc")
        );

        // ③ `{ value }` —— `call_worker_mp` 对标量的兜底包装
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("value"),
                MpValue::from("abc")
            )]))
            .as_deref(),
            Some("abc")
        );

        // ④ 空串 / Nil 都当没有，不能当成一个 id 去启动
        assert_eq!(read_id(&MpValue::Nil), None);
        assert_eq!(read_id(&MpValue::from("")), None);
        assert_eq!(
            read_id(&MpValue::Map(vec![(
                MpValue::from("id"),
                MpValue::from("")
            )])),
            None
        );
    }

    /// 回归闸：`read_install_id` 认错形态 ⇒ 轮询回「无效或已过期的安装会话」，
    /// 那句话是 sidecar 对「Map 里没这个 key」的回应，看着像过期，实际是参数没接上。
    #[test]
    fn read_install_id_accepts_bare_string_and_wrappers() {
        // ① 裸字符串 —— 渲染层真实形态（`plugin-panel-qr.tsx:235-238`）
        assert_eq!(
            read_install_id(&MpValue::from("inst-1")).as_deref(),
            Some("inst-1")
        );

        // ② 三种对象包装
        for key in ["installId", "id", "value"] {
            assert_eq!(
                read_install_id(&MpValue::Map(vec![(
                    MpValue::from(key),
                    MpValue::from("inst-1")
                )]))
                .as_deref(),
                Some("inst-1"),
                "key={key} 应能取到 installId"
            );
        }

        // ③ 首尾空白吃掉
        assert_eq!(
            read_install_id(&MpValue::from("  inst-1 ")).as_deref(),
            Some("inst-1")
        );

        // ④ 空串 / Nil / 空对象 —— 一律判无，壳侧直接回错误，不拉 sidecar
        assert_eq!(read_install_id(&MpValue::from("")), None);
        assert_eq!(read_install_id(&MpValue::Nil), None);
        assert_eq!(read_install_id(&MpValue::Map(vec![])), None);
        assert_eq!(
            read_install_id(&MpValue::Map(vec![(
                MpValue::from("installId"),
                MpValue::from("   ")
            )])),
            None
        );
    }

    /// 回归闸：`is_channel_tool` 的分界线（T-160）。
    ///
    /// 这条判据同时决定「反向请求是被转发给 sidecar」还是「回一句
    /// Tauri 壳尚未实现」—— 判宽了会把 `install-*` 误送进渠道工具分发器，
    /// 判窄了 agent 的媒体发送工具会永久失败。两种都只在真机跑渠道时才暴露。
    #[test]
    fn is_channel_tool_covers_media_and_bitable_but_not_install() {
        // ① 14 条该走的
        for method in [
            "plugin:feishu:send-image",
            "plugin:feishu:send-file",
            "plugin:feishu:send-mention",
            "plugin:feishu:send-urgent",
            "plugin:feishu:list-members",
            "plugin:feishu:bitable:list-apps",
            "plugin:feishu:bitable:list-tables",
            "plugin:feishu:bitable:list-fields",
            "plugin:feishu:bitable:get-records",
            "plugin:feishu:bitable:create-records",
            "plugin:feishu:bitable:update-records",
            "plugin:feishu:bitable:delete-records",
            "plugin:weixin:send-image",
            "plugin:weixin:send-file",
        ] {
            assert!(is_channel_tool(method), "{method} 应判为渠道工具");
        }

        // ② 扫码绑定有壳侧专门实现，不能落进渠道分发器
        assert!(!is_channel_tool("plugin:feishu:install-start"));
        assert!(!is_channel_tool("plugin:feishu:install-poll"));

        // ③ 配置层与回复出口不归它管
        for method in ["plugin:list", "plugin:exec", "plugin:status"] {
            assert!(!is_channel_tool(method), "{method} 不该判为渠道工具");
        }

        // ④ 微信登录（T-183 已补）：`channel::handle` 里有专门分支做 sessionKey
        // 校验，但**这里仍然判为渠道工具** —— 反向入口（worker 里的 agent 工具）
        // 走 `reverse.rs:266` 的同一个判据，转发方法名 `plugin/weixin/login-start`
        // 与 sidecar 注册名一致。判成 false 会让反向那条路掉进「尚未实现」。
        assert!(is_channel_tool("plugin:weixin:login-start"));
        assert!(is_channel_tool("plugin:weixin:login-wait"));
    }
}
