//! 终端域（T-182 / T-539）：整域转发给 worker 的 C# ConPTY。
//!
//! ## 只有一条后端
//!
//! T-632 起旧的 node-pty 后端（sidecar 里的 `terminal-handlers.ts`）已整条下架：
//! 默认后端自 2026-12-03 就是 worker，双轨验完后不再保留第二档。
//! 老配置里的后端选择字段（以及壳侧环境变量）一律不读 —— 它们只是
//! 没人消费的历史数据，**这里没有迁移代码**。
//!
//! 历史：旧路是 sidecar 里的 Node 原生 PTY 模块（只能在 Node 里加载），
//! T-539 双轨期与 worker 的 `MiniPty` + `TerminalManager` 并存，T-632 下架。
//!
//! ## 为什么终端的正向通道不走 `guess_worker_method`
//!
//! 名字恰好对得上（`terminal:create` → `terminal/create`），但**不能**靠猜：
//! 兜底分支只做方法名透传，返回形状是 worker 原样的 `{session, error}`，而渲染层
//! 认的是 TS 侧 handler 摊平后的 `{id, shell, …}`（见 [`adapt`]），界面上表现为
//! dock 打开后一片空白、输入无回显、而且**不报错**（`dispatch.rs:283-288` 记的就是这个坑）。
//! 所以这条通道在这里显式判，不留给兜底。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, mp_to_json, AppState};

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
///
/// **必须早于 `bridge.rs` 的兜底分支**：兜底只透传方法名、不拌返回形状，
/// 终端面板会看到一个空列表（见文件头）。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    if !channel.starts_with("terminal:") {
        return None;
    }
    Some(forward_worker(state, channel, args).await)
}

async fn forward_worker(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    call_worker_adapted(&state.worker, channel, args.clone()).await
}

async fn call_worker_adapted(
    worker: &crate::worker::Worker,
    channel: &str,
    args: MpValue,
) -> Result<JsonValue, String> {
    let method = channel.replace(':', "/");
    let value = call_worker_public(worker, &method, args).await?;
    Ok(adapt(channel, mp_to_json(&value)))
}

/// 把 worker 的返回形状扳成渲染层/探针认的那个。
///
/// 渲染层一行不改，所以这里要对齐的是 **TS 侧 handler 的返回**，不是 worker 的：
///   * `terminal:create` —— TS 把会话字段摊在顶层（`{id, shell, cwd, …}`），worker 回
///     `{session, error}`，必须摊平；失败时 TS 回 `{error}`，同样对齐。
///   * `terminal:get` —— TS 回 `{success:true, session}` / `{success:false, error}`。
///   * `terminal:list` —— TS 直接回**数组**（`listTerminalSessionRecords(true)`）。
///   * `terminal:input` / `terminal:kill` —— TS 成功回 `{success:true}`、失败回 `{error}`。
///   * `resize` / `read` —— 两边形状本来就一致，原样过。
fn adapt(channel: &str, value: JsonValue) -> JsonValue {
    let error = value
        .get("error")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    match channel {
        "terminal:create" => match error {
            Some(err) => json!({ "error": err }),
            None => value
                .get("session")
                .cloned()
                .unwrap_or_else(|| json!({ "error": "终端后端没有返回会话" })),
        },
        "terminal:get" => match error {
            Some(err) => json!({ "success": false, "error": err }),
            None => match value.get("session").cloned() {
                Some(session) => json!({ "success": true, "session": session }),
                None => json!({ "success": false, "error": "终端后端没有返回会话" }),
            },
        },
        "terminal:list" => value
            .get("sessions")
            .cloned()
            .unwrap_or_else(|| JsonValue::Array(vec![])),
        "terminal:input" | "terminal:kill" => match error {
            Some(err) => json!({ "error": err }),
            None => json!({ "success": true }),
        },
        _ => value,
    }
}
