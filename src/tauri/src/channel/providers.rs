//! 内置渠道提供方描述符（T-153）。
//!
//! 这段是**纯静态数据**，不碰 worker、不碰 sidecar —— 抽出来单独一个文件，
//! 是因为它改动的理由和别处完全不同：只有旧实现 `channel-descriptors.ts` 变了
//! 才需要动它。放在 `channel.rs` 中间会让人以为它和 CRUD 逻辑是一回事。
//!
//! ⚠️ `label` 是 i18n key，渲染层按 key 取译名。改字段名/类型必须同步旧实现。

use serde_json::{json, Value as JsonValue};

/// 内置渠道提供方描述符，逐字段对齐 `src/main/channels/channel-descriptors.ts`。
///
/// 为什么要在壳里再存一份：`plugin:list-providers` 的返回值决定渠道面板上有哪几个
/// 可选项、每个选项要填哪些字段。它纯粹是静态元数据，旧实现也是常量。
/// 真正的持久化配置在 worker 的 `plugins.json`，两者不冲突。
///
/// ⚠️ 改这里必须同步改 `channel-descriptors.ts` —— 否则同一个配置项在
/// 旧实现和本仓显示成两个名字（`label` 是 i18n key，渲染层按 key 取译名）。
pub(super) fn providers() -> JsonValue {
    // 旧实现 `channel-descriptors.ts:19-25` 的 wsRelayField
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

/// 微信的默认服务端地址，旧实现 `weixin-login.ts` 里同名常量。
pub(super) const DEFAULT_WEIXIN_BASE_URL: &str = "https://ilinkai.weixin.qq.com";

/// 实例允许保留的字段。老数据里带上来的其它键会在 `plugin:list` 里被删掉 ——
/// 这是旧实现的既有行为（`channel-plugin-handlers.ts:349-359`），不是这里加的。
pub(super) const INSTANCE_KEYS: [&str; 10] = [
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
pub(super) fn new_instance_id() -> String {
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
pub(super) fn descriptor_of(provider_type: &str) -> Option<JsonValue> {
    providers()
        .as_array()?
        .iter()
        .find(|d| d.get("type").and_then(JsonValue::as_str) == Some(provider_type))
        .cloned()
}

/// `plugin:list-providers`
pub(super) fn list_providers() -> JsonValue {
    providers()
}
