//! 渠道**配置层**（T-153）：`plugin:*` 里不需要运行时的那几条。
//!
//! ## 为什么只做「配置层」
//!
//! 旧实现的 `plugin:*` 一共 13 条（`channel-plugin-handlers.ts`），但它们的依赖分两类：
//!
//! | 类别 | 通道 | 依赖 |
//! |---|---|---|
//! | **配置层** | `list-providers` `list` `add` `update` `remove` `settings-get` `settings-set` | 只读写 `plugins.json` / 全局设置 —— worker 侧已有 `channel/config-*`、`channel/settings-*` |
//! | **运行时层** | `start` `stop` `status` `exec` `sessions:*` `stream:*` `weixin:login-*` … | 需要长期活着的 `ChannelManager` + WebSocket 连接，只能放 sidecar |
//!
//! 运行时层在 `channel/runtime.rs`。本文件管「渠道能显示、能改配置、能保存」。
//!
//! ## 忠实移植，不重新设计
//!
//! `plugin:list` 在 Electron 侧不是裸读配置，而是一段**数据迁移**（去重 / 自动播种 /
//! schema 同步 / 排序），累计改了几年数据。这里逐条照搬（`channel-plugin-handlers.ts:264-374`），
//! 包括那些看着奇怪的副作用（清 `projectId`、白名单删字段）—— 它们是给老数据兜底的，
//! 少一条就会让某些用户的配置在第一次打开时被写坏。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use std::sync::Arc;

use crate::bridge::mp_to_json;
use crate::worker::Worker;

mod config;
mod extension_js;
mod providers;
mod runtime;

// `reverse.rs` 与 `handle` 都走 `crate::channel::xxx` 这套路径，保持原符号可见性不变。
pub(crate) use extension_js::{is_extension_js_channel, runtime_extension_js_tool};
pub(crate) use runtime::{is_channel_tool, runtime_channel_tool, runtime_exec};

use config::{add, list, remove, settings_get, settings_set, update};
use providers::list_providers;
use runtime::{
    runtime_feishu_install_poll, runtime_feishu_install_start, runtime_session_task_complete,
    runtime_start, runtime_status, runtime_stop, runtime_weixin_login_start,
    runtime_weixin_login_wait,
};

// 下面这些只被 `channel/tests.rs` 的 `use super::*` 用到。
// 生产路径在各自模块内部自用，这里集中转出可以避免生产构建报 unused。
#[cfg(test)]
use providers::{new_instance_id, providers, DEFAULT_WEIXIN_BASE_URL};
#[cfg(test)]
use runtime::{read_exec_target, read_install_id, read_task_id};

/// worker 的 CRUD 统一回 `{ success, error? }`，原样透出去即可。
pub(super) fn normalize_mutation(result: &MpValue) -> JsonValue {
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
    sidecar: &Arc<crate::sidecar::Slot>,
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
        // 与 `is_channel_tool` 的理由相同：旧实现往 `plugin:feishu:` 下加第 15 条时，
        // sidecar 那边补个字符串就够，壳这边不用再改一次。写死白名单的话，
        // 每次同步旧实现都会漏，而漏的症状是「工具莫名失败」，不比报错好查。
        //
        // 注意 `plugin:feishu:install-*` 必须排除 —— 上面两条已有专门实现，
        // 它们要的是 `startFeishuInstall` 的模块级 `sessions` Map，
        // 当成渠道工具转发会走进 `executeFeishuChannelTool` 的 `Unknown channel method`。
        _ if is_channel_tool(channel) => {
            Some(runtime_channel_tool(sidecar, worker, channel, args).await)
        }

        // ── 扩展 JS 运行时（T-297）──
        //
        // 与 `plugin:` / `ssh:` 同一类缺口：没有这条分支，渲染层的
        // `extension-js:list-tools` 会落到 `_ => None` 交给 `bridge.rs` 兜底，
        // 兜底把它猜成 `extension-js/list-tools` 发给 **worker**，而 worker 里
        // 根本没有这个注册 —— 回报会是「壳侧没有实现」，与事实（sidecar 里三条都注册了）相反。
        _ if is_extension_js_channel(channel) => {
            Some(runtime_extension_js_tool(sidecar, worker, channel, args).await)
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
/// 旧实现 `registerChannelMessagePackHandler<string>('plugin:start', async (id) => …)`
/// 收的就是**裸字符串**。只判对象会让真实调用一律回「缺 id」，
/// 而且不报错、不抛异常 —— 这正是 `plugin-asset:*`（T-151）踩过的同一个坑。
pub(super) fn read_id(args: &MpValue) -> Option<String> {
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


#[cfg(test)]
mod tests;
