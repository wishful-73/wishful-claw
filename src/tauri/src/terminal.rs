//! 终端域（T-182）：整块转发给 sidecar。
//!
//! ## 为什么终端必须活在一个 Node 进程里
//!
//! 旧实现的终端就是 `node-pty`（613 行的会话管理 + 170 行的 agent 反向处理）。
//! 本仓要的是「和旧实现一样的终端」，而不是「一个能敲命令的框」—— 后者随便写个
//! ConPTY 封装就行，但用户会立刻看出差别：历史回溯、PSReadLine 补全、
//! 回车回显、Ctrl+C 只取消当前行而不杀 shell。
//!
//! `node-pty` 是 native 模块，**只能在 Node 里加载**。所以它必须待在 sidecar。
//!
//! ## 动手前验过的三件事
//!
//! 1. `node-pty` 在**纯 Node**（不是 Electron）下能加载并跑通 ConPTY ——
//!    实测 spawn `cmd.exe` 有输出。旧实现的 `node_modules` 若为 Electron ABI 重编过，
//!    这里会直接 `LOAD FAIL`，那整条路就得重来，所以先验再写。
//! 2. `build-sidecar.mjs` 把 `node_modules` 里的一切标成 external ——
//!    `node-pty` 不会被打进 bundle，运行时从 `node_modules` 加载。
//! 3. 事件链**已经是通的，零改动**：sidecar 的 `{kind:"event", name, payload}`
//!    到 `sidecar.rs::dispatch_incoming` 再到 `events::emit_to_renderer`，
//!    后者查 `MESSAGEPACK_EVENTS`（`terminal:created/output/exit` 都在里面）
//!    自动加 `:msgpack` 后缀并真编成 MessagePack。渲染端 shim 订阅的正是一这个名字。
//!
//! ## 壳侧为什么不设白名单
//!
//! 与 `ssh.rs` 同一条理由：`terminal:` 前缀一律透传。白名单漏一条 = 这条通道
//! 静默回落到「猜方法名发给 worker」，worker 零注册，界面不报错也没反应。

use crate::bridge::{mp_to_json, AppState};
use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
///
/// **必须早于 `bridge.rs` 的兜底分支**：兜底会把 `terminal:create` 猜成
/// `terminal/create` 发给 worker，worker 零注册，返回的是「未知方法」，
/// 而终端面板只看到一个空列表。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    if !channel.starts_with("terminal:") {
        return None;
    }
    Some(forward(state, channel, args).await)
}

/// 转发一条终端通道到 sidecar。
///
/// 方法名冒号换斜杠（`terminal:create` → `terminal/create`），与
/// `runtime.mjs` 的斜杠键表对齐。终端域没有多级冒号，`replace` 足够。
async fn forward(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match state.sidecar.ensure(std::sync::Arc::clone(&state.worker)).await {
        Ok(live) => live,
        Err(error) => return Err(format!("终端运行时进程起不来：{error}")),
    };

    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(value) => Ok(mp_to_json(&value)),
        Err(error) => Err(format!("终端请求失败（{channel}）：{error}")),
    }
}
