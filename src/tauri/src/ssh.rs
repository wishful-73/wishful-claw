//! SSH 域（T-181）：整块转发给 sidecar。
//!
//! ## 为什么整个域都在 sidecar
//!
//! 连接池、SFTP、分块传输，旧实现全在 Node `ssh2` 上（约 1600 行，跑了很久）。
//! `ssh2` 和 `@types/ssh2` 本来就在本仓 `package.json` 里（T-150 搬 sidecar 时
//! 一起带过来的），所以这条路一个依赖都不用新增。
//!
//! 换成 Rust 直写（`russh`）要自己实现 SFTP 分块、进度事件，还要把 tokio 运行时
//! 和 Tauri 的运行时隔开 —— 全是为了「不用 Node」这个目的本身，收益为零。
//!
//! ## 壳侧为什么只有这么点代码
//!
//! 与 MCP（`mcp.rs`）不同：MCP 有 4 条**配置层**必须在壳本地做（T-076 的教训 ——
//! 面板列服务器不能依赖 sidecar 存活）。SSH 没有这个问题，连接清单存在 worker 的
//! `ssh_connections` 表里，由 sidecar 反过来请求 worker 读 —— sidecar 起不来时
//! 面板本来就该报错，不需要壳本地兜一份缓存。
//!
//! 所以这里**不设通道白名单**：`ssh:` 前缀一律透传。理由是不想让「旧实现新加了一条
//! ssh 通道」变成一次必须同步修改两个仓库的动作 —— 白名单漏一条就是这个通道
//! 静默回落到「猜方法名发给 worker」，worker 零注册，表现是一片空白且不报错，
//! 这正是 T-181 登记的那个现象。

use crate::bridge::{mp_to_json, AppState};
use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    if !channel.starts_with("ssh:") {
        return None;
    }
    Some(forward(state, channel, args).await)
}

/// 转发一条 SSH 通道到 sidecar。
///
/// 方法名**全部**冒号换斜杠（`ssh:fs:list-dir` → `ssh/fs/list-dir`），
/// 与 `runtime.mjs` 的 `channel.replace(/:/g, '/')` 同一规则。用 `replace` 而不是
/// `replacen` —— 后者只换第一个，`ssh:fs:*` 那 15 条会全错。
async fn forward(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match state.sidecar.ensure(std::sync::Arc::clone(&state.worker)).await {
        Ok(live) => live,
        // 起不来要说清是「运行时进程」的问题，不是「这条 SSH 命令配错了」。
        // 设置页会把这个 error 原样显示出来。
        Err(error) => return Err(format!("SSH 运行时进程起不来：{error}")),
    };

    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(value) => Ok(mp_to_json(&value)),
        Err(error) => Err(format!("SSH 请求失败（{channel}）：{error}")),
    }
}
