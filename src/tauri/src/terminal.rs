//! 终端域（T-182 / T-539 刀 2c）：两条后端 + 分流转发。
//!
//! ## 为什么会有两条后端
//!
//! 旧路是 sidecar 里的 `node-pty`（native 模块，只能在 Node 里跑，见下文「为什么必须活在 Node」）。
//! 刀 2b 起 worker 里也有了一份 ConPTY 实现（`MiniPty` + `TerminalManager`），
//! 但那时**没有接线**：命令注册了，没人调。刀 2c 就是这根线。
//!
//! ## 开关（刀 4：env → 设置 → 默认）
//!
//! 优先级从高到低：
//!   1. `WISHFUL_TERMINAL_BACKEND`：环境变量，诊断 / 临时回退用，永远赢；
//!   2. `settings/general.json` 的 `wishfulclaw-settings.state.terminalBackend`：设置页 → 系统 → 「终端后端」；
//!   3. 默认 `worker`（C# ConPTY）—— 2026-12-03 老大指定的双轨期取值。
//!
//! 读设置只在**进程第一次用到终端**时做一次，因为会话一旦起在哪边就不能换边（同一个
//! tab 不能一半在 sidecar 一半在 worker）。所以设置页的文案写的是「重启后生效」，
//! 而不是给一个其实不会立刻变的开关。
//!
//! **双轨期的临时默认是 worker** —— 老大 12-03 要的就是「能在壳里看到 C# 终端」，
//! 默认走旧的等于没接。出问题一行设置或一行 env 就能回退，不用改代码。
//!
//! ## 为什么正向六条和反向三条必须打在同一个后端上
//!
//! agent 起的终端要出现在底栏的 tab 里，靠的是「同一批会话」。所以 `terminal:*`
//! 九条**同进同退**：开关决定去 sidecar 还是 worker，不存在「create 在 A、read 在 B」。
//! 反向右向的分流在 `reverse.rs`，它同样读这里的选择。
//!
//! ## 为什么终端的正向通道不走 `guess_worker_method`
//!
//! 名字恰好对得上（`terminal:create` → `terminal/create`），但**不能**靠猜：
//! 兜底分支在 worker 零注册时只会回「未知方法」，界面上表现为 dock 打开后一片空白、
//! 输入无回显、而且**不报错**（`dispatch.rs:282-287` 记的就是这个坑）。所以两条路
//! 都在这里显式判，不留给兜底。

use std::path::Path;
use std::sync::OnceLock;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, mp_to_json, AppState};

/// 终端由谁托管。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    /// sidecar 的 `node-pty`（旧路，双轨期保底）。
    Sidecar,
    /// worker 的 ConPTY（`MiniPty`，新路）。
    Worker,
}

/// 本次进程选定的后端。第一次读取时把选择与**来源**写进日志 ——
/// 排查「到底跑的是哪条」时，日志里那一行比任何断言都直接。
///
/// `data_dir` 只为读设置文件；一旦定下就不再重读（见文件头）。
pub fn backend(data_dir: &Path) -> Backend {
    static CHOSEN: OnceLock<Backend> = OnceLock::new();
    *CHOSEN.get_or_init(|| {
        let (chosen, source) = resolve(data_dir);
        let name = match chosen {
            Backend::Sidecar => "sidecar(node-pty)",
            Backend::Worker => "worker(ConPTY)",
        };
        crate::log::log_line(&format!("终端后端：{name}｜来源={source}"));
        chosen
    })
}

/// 环境变量 > 设置文件 > 默认。返回「选了哪条」与「从哪读到的」，后者只进日志。
fn resolve(data_dir: &Path) -> (Backend, &'static str) {
    let raw = std::env::var("WISHFUL_TERMINAL_BACKEND").unwrap_or_default();
    let trimmed = raw.trim().to_ascii_lowercase();
    if !trimmed.is_empty() {
        if let Some(backend) = parse_backend(&trimmed) {
            return (backend, "环境变量 WISHFUL_TERMINAL_BACKEND");
        }
        crate::log::log_line(&format!(
            "终端后端取值无效（WISHFUL_TERMINAL_BACKEND={raw}），按设置/默认走"
        ));
    }
    if let Some(backend) = backend_from_settings(data_dir) {
        return (backend, "设置 → 系统 → 终端后端");
    }
    (Backend::Worker, "默认值")
}

/// 从 `settings/general.json` 的 `wishfulclaw-settings.state.terminalBackend` 取选择。
/// 读不出来 / 文件还没写出来 → `None`（交给默认值），不回写任何东西。
fn backend_from_settings(data_dir: &Path) -> Option<Backend> {
    let text = std::fs::read_to_string(data_dir.join("settings").join("general.json")).ok()?;
    let root: serde_json::Value = serde_json::from_str(&text).ok()?;
    let raw = root
        .get("wishfulclaw-settings")?
        .get("state")?
        .get("terminalBackend")?
        .as_str()?;
    parse_backend(&raw.trim().to_ascii_lowercase())
}

fn parse_backend(raw: &str) -> Option<Backend> {
    match raw {
        "sidecar" => Some(Backend::Sidecar),
        "worker" => Some(Backend::Worker),
        _ => None,
    }
}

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
    Some(match backend(&state.data_dir) {
        Backend::Worker => forward_worker(state, channel, args).await,
        Backend::Sidecar => forward_sidecar(state, channel, args).await,
    })
}

// ───────────────────────── worker 路 ─────────────────────────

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

// ───────────────────────── sidecar 路（原样保留） ─────────────────────────

/// 转发一条终端通道到 sidecar。
///
/// 方法名冒号换斜杠（`terminal:create` → `terminal/create`），与
/// `runtime.mjs` 的斜杠键表对齐。终端域没有多级冒号，`replace` 足够。
async fn forward_sidecar(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match state
        .sidecar
        .ensure(std::sync::Arc::clone(&state.worker))
        .await
    {
        Ok(live) => live,
        Err(error) => return Err(format!("终端运行时进程起不来：{error}")),
    };

    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(value) => Ok(mp_to_json(&value)),
        Err(error) => Err(format!("终端请求失败（{channel}）：{error}")),
    }
}

// ───────────────────────── 旧路（sidecar）为什么必须活在 Node ─────────────────────────
//
// 旧实现的终端就是 `node-pty`（613 行的会话管理 + 170 行的 agent 反向处理）。
// 本仓要的是「和旧实现一样的终端」，而不是「一个能敲命令的框」—— 后者随便写个
// ConPTY 封装就行，但用户会立刻看出差别：历史回溯、PSReadLine 补全、
// 回车回显、Ctrl+C 只取消当前行而不杀 shell。
//
// `node-pty` 是 native 模块，**只能在 Node 里加载**。所以它必须待在 sidecar。
// 这也是 worker 路（刀 2b/2c）存在的理由：让终端不再依赖一个 Node 进程。
//
// ## 事件链两条都能到渲染层
//
// sidecar 的 `{kind:"event", name, payload}` → `sidecar.rs::dispatch_incoming`
// → `events::emit_to_renderer`，后者查 `MESSAGEPACK_EVENTS`
// （`terminal:created/output/exit` 都在里面）自动加 `:msgpack` 后缀并真编成 MessagePack。
// worker 那条同理（`boot_worker.rs` 的 sink），所以换后端时渲染层一行不用改。
