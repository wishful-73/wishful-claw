//! 渠道**运行时层**（T-150 / T-154 / T-156 / T-183 / T-229）。
//!
//! 这些通道必须问 sidecar 而不是壳自己答 —— 只有那个进程知道渠道到底连没连上，
//! 也只有它持有 `ChannelManager` 与 WebSocket 长连接。
//!
//! ## 懒启动的边界（最容易做错的地方）
//!
//! | 通道 | 要不要拉起 sidecar | 理由 |
//! |---|---|---|
//! | `plugin:status` | **不** | 界面打开就轮询；替它拉起等于「看一眼就常驻 60 MB」 |
//! | `plugin:stop` | **不** | 没跑的东西「停下来」本来就已达成，幂等 |
//! | `plugin:start` / `plugin:exec` | **要** | 用户点了启动 / 要发消息，就是「我要用渠道」 |
//!
//! ## 不假装成功
//!
//! `plugin:start` 回 success 会让人在飞书上干等一条永远不来的消息，比报错糟得多。
//! 凭证不对 / 网络不通一律如实回失败。

use std::sync::Arc;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::mp_to_json;
use crate::worker::Worker;

use super::{normalize_mutation, read_id};

/// 从 `plugin:exec` 的参数里取出 `(pluginId, action)`，两者都必须非空。
///
/// 单独抽出来是为了**能在拉起 sidecar 之前校验**：
/// 参数不全时 fork 一个 Node 进程去问它是纯浪费，而且报回来的错
/// （`Plugin xxx is not running`）指向错的地方 —— 真实原因是参数没给。
///
/// 单独抽出来还有第二个理由：这是唯一能脱离 sidecar 做单测的部分。
pub(crate) fn read_exec_target(value: &JsonValue) -> Option<(String, String)> {
    let plugin_id = value.get("pluginId").and_then(JsonValue::as_str)?.trim();
    let action = value.get("action").and_then(JsonValue::as_str)?.trim();
    if plugin_id.is_empty() || action.is_empty() {
        return None;
    }
    Some((plugin_id.to_string(), action.to_string()))
}

/// `plugin:exec` —— 渠道动作的统一入口，也是**回复消息的唯一出口**。
///
/// 参数形状（旧实现 `channel-plugin-handlers.ts:485-492`）：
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
        // 与旧实现文案一致地用 `error` 字段回业务失败，不是抛异常 ——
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

    // 参数原样转发：sidecar 侧就是旧实现那份 `executePluginAction`，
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
/// 而媒体发送、@提及、加急、多维表格是各平台自己的 API（旧实现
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
/// 旧实现往 `plugin:feishu:` 下加新工具（比如将来的 `recall`）时，sidecar 侧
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
pub(crate) fn read_install_id(args: &MpValue) -> Option<String> {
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
pub(crate) async fn runtime_feishu_install_start(
    sidecar: &crate::sidecar::Slot,
    worker: &Arc<Worker>,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let value = crate::bridge::mp_to_json(args);
    // 旧实现 `startFeishuInstall(domain)` 只认 `feishu` / `lark`，其它一律按 feishu。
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
pub(crate) async fn runtime_feishu_install_poll(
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
/// `{ pluginId, baseUrl?, routeTag?, accountId?, force }`，旧实现 handler
/// （`channel-plugin-handlers.ts:210-239`）至少吃 `accountId` / `baseUrl` /
/// `routeTag` / `force` 四个。**少透一个就是一处静默降级** —— 比如丢了
/// `accountId`，微信侧每次都会新建一个 sessionKey，扫码记录对不上。
///
/// 所以这里不学飞书那样只挑一个 `domain`，直接 `mp_to_json` 全量转发。
pub(crate) async fn runtime_weixin_login_start(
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
pub(crate) async fn runtime_weixin_login_wait(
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
pub(crate) async fn runtime_status(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {    let id = read_id(args).unwrap_or_default();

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
/// 旧实现语义（`channel-plugin-handlers.ts:494-497`）：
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
pub(crate) async fn runtime_session_task_complete(
    sidecar: &crate::sidecar::Slot,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let task_id = read_task_id(args);

    if task_id.is_empty() {
        // 渲染层 `completeChannelTaskId` 已经 `if (!taskId) return`，
        // 真走到这里是调用方有 bug。回 `false` 而不是报错：旧实现也是这么做的。
        return Ok(json!({ "success": false }));
    }

    let Some(live) = sidecar.current().await else {
        // sidecar 没起来 ⇒ 队列必然为空 ⇒ 没有任务可完成。
        // 这与旧实现「taskId 未命中」是同一类结果，如实回 false。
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
pub(crate) fn read_task_id(args: &MpValue) -> String {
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
pub(crate) async fn runtime_stop(sidecar: &crate::sidecar::Slot, args: &MpValue) -> Result<JsonValue, String> {    let Some(live) = sidecar.current().await else {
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
pub(crate) async fn runtime_start(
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

