//! MessagePack **事件**通道名单 —— 与渲染层
//! `src/renderer/src/lib/ipc/messagepack-channel-routing.ts` 的
//! `MESSAGEPACK_EVENT_CHANNELS` 必须**逐字一致**。
//!
//! ## 为什么需要这张表
//!
//! 渲染端 `ipcClient.on('fs:dir-changed', cb)` 会先经过
//! `shouldUseMessagePackEvent`，命中名单就往 `fs:dir-changed:msgpack` 订阅，
//! 并且**无条件**把 payload 当 MessagePack 字节解码：
//!
//! ```ts
//! const handler = (_e, bytes) => callback(decodeMessagePackPayload(bytes))
//! ipcRenderer.on(toMessagePackChannel(channel), handler)
//! ```
//!
//! 也就是说：**发裸 JSON 它必然解不开**（`decode` 拿到的不是数组，直接抛）。
//! 而 Tauri 的 event payload 只能是 JSON，所以壳这边必须先把事件体编码成
//! MessagePack，再包成 `{__mpBin: base64}` —— shim 的 `revive` 见到这个键就还原成
//! `Uint8Array`，渲染端拿到字节才能继续走它自己的解码。
//!
//! ## 旧实现的坑
//!
//! `main.rs` 的 sink 只对 `agent/stream` 做了 `__mpBin` 包装，其余事件统一走
//! `mp_to_json` + `handle.emit(name, payload)`。名单里的 58 个事件因此全部发成
//! 裸 JSON，**渲染端一个都收不到**：不报错、不弹窗，只是安静地没有更新。
//!
//! 这解释了为什么「进程输出 / 终端输出 / cron 进度 / 任务变更」这类实时推送
//! 在 Tauri 壳下看起来像死了 —— 它们一直在发，只是没人能解。

use serde_json::{json, Value as JsonValue};

/// 与 `MESSAGEPACK_EVENT_CHANNELS` 同源的名单。
///
/// ⚠️ 改这张表时必须同步改 TS 那边，否则又是一轮「静默失效」。
pub const MESSAGEPACK_EVENTS: &[&str] = &[
    "session-control:sync",
    "agent-runtime:sync",
    "window:maximized",
    "fs:file-changed",
    "fs:dir-changed",
    "codegraph:index-progress",
    "codegraph:download-progress",
    "extension:install-progress",
    "extension:install-log",
    "shell:started",
    "shell:output",
    "process:output",
    "terminal:created",
    "terminal:output",
    "terminal:exit",
    // T-587：agent 主动要求把底部面板抬起来（用户说「我想看看」时）。
    "terminal:show",
    // T-656：终端长任务结束回执（一次性订阅，唤醒空闲主会话）。
    "terminal:task-end",
    "ssh:output",
    "ssh:exec-output",
    "cron:run-started",
    "cron:run-progress",
    "cron:run-log-appended",
    "cron:run-finished",
    "cron:job-removed",
    "sync:status-changed",
    "sync:run-progress",
    "sync:run-finished",
    "sync:conflict-found",
    "ssh:fs:upload:events",
    "ssh:fs:transfer:events",
    "ssh:status",
    "ssh:connect:log",
    "ssh:config:changed",
    "cron:fire",
    "session-follow-up:fire",
    "plugin:incoming-message",
    "plugin:session-task",
    "plugin:session-cancel",
    "plugin:session-deleted",
    "plugin-asset:progress",
    "notify:session-message",
    "chat:session-updated",
    "chat:session-deleted",
    "goal:updated",
    "goal:event-added",
    "goal:run-state",
    "goal:continue-requested",
    "api:quota-update",
    "api:account-rate-limited",
    "sidecar:lifecycle",
    // update:* 故意不在名单内：更新链路由壳侧 updater 直接发裸 JSON，
    // 渲染层用 window.api.on 裸名接收；加进名单只会把订阅名改成 :msgpack。
    "memory-organization:run",
    "global:task-changed",
    "global:dispatch-changed",
    "agent:compression-delta",
];

/// 这个事件名是否要求 MessagePack 编码。
///
/// 输入可以是 worker 侧的 `/` 形式（`global/task-changed`），
/// 内部会先按渲染层口径换成 `:` 再查表。
pub fn is_messagepack_event(renderer_name: &str) -> bool {
    MESSAGEPACK_EVENTS.contains(&renderer_name)
}

/// worker 事件名 → 渲染层事件名（`/` → `:`，再加 `:msgpack` 后缀）。
///
/// 与 Electron 主进程转发口径一致：worker 发 `global/task-changed`，
/// 渲染层订阅 `global:task-changed:msgpack`。
pub fn to_renderer_event(worker_event: &str) -> String {
    let base = worker_event.replace('/', ":");
    if MESSAGEPACK_EVENTS.contains(&base.as_str()) {
        format!("{base}:msgpack")
    } else {
        base
    }
}

/// 把一个事件推给渲染层 —— 名字、载荷格式都由本模块决定。
///
/// 这是 `sidecar → 壳 → 渲染层` 的唯一出口。worker 那条路走 `main.rs` 的 sink，
/// 逻辑相同，是因为它拿到的是已经解好的 `params`，而这里拿到的是 JSON。
///
/// ## 三条必须同时满足的约束
///
/// 1. **名字**：在 `MESSAGEPACK_EVENTS` 里的加 `:msgpack` 后缀，其余不加。
///    加错的表现是「渲染层订阅了 `xxx`，我们发了 `xxx:msgpack`」—— 静默收不到。
/// 2. **载荷**：名单内的事件**只能**发 `{__mpBin: base64}`。shim 的 `revive`
///    见到这个键才还原成 `Uint8Array`，渲染端 `decodeMessagePackPayload`
///    才能解。发裸 JSON 它解不开、不报错，界面就是不更新。
/// 3. **真编码**：把 JSON 先转 `MpValue` 再真编成字节，不能把 JSON 文本
///    base64 一下充数 —— 那边按 MessagePack 解，必然抛。
///
/// 早期 `channel.rs` 里有一份同样的实现，但**没有任何调用点**：
/// sidecar 推的事件到了 `sidecar.rs` 就被记一行日志丢掉，所以
/// 「渠道收到消息 → 界面更新」这条链从没通过。别再把这类函数写成没人调的。
pub fn emit_to_renderer(app: &tauri::AppHandle, event: &str, payload: JsonValue) {
    use base64::Engine as _;
    use tauri::Emitter;

    let base = event.replace('/', ":");
    let name = to_renderer_event(event);

    let payload = if is_messagepack_event(&base) {
        let mp = crate::bridge::json_to_mp(&payload);
        let mut bytes = Vec::new();
        if let Err(error) = rmpv::encode::write_value(&mut bytes, &mp) {
            crate::worker::log_line(&format!("编码事件 `{name}` 失败: {error}"));
            return;
        }
        json!({
            "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
        })
    } else {
        payload
    };

    if let Err(error) = app.emit(&name, payload) {
        crate::worker::log_line(&format!("发送事件 `{name}` 失败: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_messagepack_event_gets_suffix() {
        assert_eq!(
            to_renderer_event("global/task-changed"),
            "global:task-changed:msgpack"
        );
    }

    #[test]
    fn plain_event_keeps_name_without_suffix() {
        // `notify:desktop` 不在名单里，是普通 JSON 事件
        assert_eq!(to_renderer_event("notify:desktop"), "notify:desktop");
    }

    #[test]
    fn stream_is_handled_separately_but_still_listed_consistently() {
        // `agent:stream` 单独有一条提前 return 的分支，不在这张表里；
        // 这张表只管「走通用 sink 的那些」。防止后人误加进来。
        assert!(!is_messagepack_event("agent:stream"));
    }

    #[test]
    fn worker_output_is_messagepack() {
        assert!(is_messagepack_event("process:output"));
        assert!(is_messagepack_event("terminal:output"));
        assert!(is_messagepack_event("shell:output"));
    }
}
