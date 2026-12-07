//! 渠道配置的增删改查与全局设置（T-153）。
//!
//! ## 这一层为什么不能放 worker
//!
//! 它读写的 `plugins.json` 本来就在 worker 侧，但**迁移逻辑必须和读取在同一处**：
//! `plugin:list` 返回的是迁移后的实例数组，迁移过就写回。放到壳里做，
//! 壳就得自己解析文件格式，旧实现一改 schema 这边全错。所以这里只做转发 +
//! 参数整形，真正的存取在 `channel/config-*`。
//!
//! ## 那些看着多余的 `json!` 包装
//!
//! worker 的 IPC 回的是 map，渲染层要的是对象。逐个手写 `json!({..})` 而不是
//! 直接透传，是因为旧实现返回的形状不统一（有的裸数组、有的包一层 `instances`），
//! 这里对齐的是**渲染层实际拿到的形状**（`channel-store.ts`）。

use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use std::sync::Arc;

use crate::bridge::{json_to_mp, mp_to_json};
use crate::worker::Worker;

use super::normalize_mutation;
use super::providers::{
    descriptor_of, new_instance_id, providers, DEFAULT_WEIXIN_BASE_URL, INSTANCE_KEYS,
};

/// `plugin:list` —— 读配置 + 迁移（逐条对齐旧实现 `channel-plugin-handlers.ts:264-374`）。
///
/// 返回值是迁移**之后**的实例数组；发生过迁移就写回，让下次读到的直接是新形态。
pub(super) async fn list(worker: &Arc<Worker>) -> Result<JsonValue, String> {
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

    // ①.5 剔除已下线的渠道实例（T-602）。
    //
    // 描述符只剩三个（微信 / QQ / 飞书），但老机器的 `plugins.json` 里还留着当年 ② 播种
    // 出来的五条（钉钉 / 企业微信 / Telegram / Discord / WhatsApp）。描述符没了，面板上
    // 查不到它属于哪个 provider，渲染层就把它显示成一条永远「未配置」的死行 —— 而且它
    // 还能被点、被启动（工厂已删，启动必失败）。
    //
    // 判据：`type` 在本仓描述符清单里 ⇒ 留，否则 ⇒ 删。这里删的是**渠道实例记录**，
    // 不是会话数据；老大 2026-12-07 的裁定是「其它的删了」，故不做软删除。
    {
        let known: Vec<String> = providers()
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|d| d.get("type").and_then(JsonValue::as_str))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let before = plugins.len();
        plugins.retain(|p| {
            p.get("type")
                .and_then(JsonValue::as_str)
                .map(|ty| known.iter().any(|k| k == ty))
                .unwrap_or(false)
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

/// `plugin:add` —— 追加一条实例（旧实现不校验重复，这里照旧）。
pub(super) async fn add(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let result = worker.request("channel/config-add", args.clone(), None).await?;
    Ok(normalize_mutation(&result))
}

/// `plugin:update` —— `{ id, patch }` 合并。
pub(super) async fn update(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
    let result = worker.request("channel/config-update", args.clone(), None).await?;
    Ok(normalize_mutation(&result))
}

/// `plugin:remove` —— 内置实例不许删（旧实现 `:422-425`）。
///
/// 参数是**裸字符串 id**，不是 `{ id }`。worker 的 `ReadId` 两种都认，
/// 但这里必须原样透传 —— 包成 `{value:...}` 就会被当成无效 id（T-151 的坑）。
pub(super) async fn remove(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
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
pub(super) async fn settings_get(worker: &Arc<Worker>) -> Result<JsonValue, String> {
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
pub(super) async fn settings_set(worker: &Arc<Worker>, args: &MpValue) -> Result<JsonValue, String> {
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
