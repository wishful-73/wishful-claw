//! 渠道运行时 sidecar 的宿主 + worker 转发桥（T-150 步骤 1）。
//!
//! ## 为什么需要 sidecar
//!
//! 渠道运行时（`src/main/channels/`，46 文件 7378 行）是 Node 写的：
//! 飞书/微信/钉钉的 SDK、WebSocket 长连接、扫码登录全在那边。
//! 用 Rust 重写不现实（三个第三方 SDK 只有 JS 版），所以保留 Node 进程，壳 fork 它。
//!
//! ## 为什么不能直连 worker（踩过的坑，别重试）
//!
//! 第一版让 sidecar 自己开命名管道连 worker，**实测 ETIMEDOUT**。根因在
//! `LocalIpcWorkerServer.cs`：
//!
//! ```text
//! maxNumberOfServerInstances: 1   // :62  只允许一个连接，壳已经占着了
//! if (sawTraffic) { ... return; } // :89  客户端一断，worker 就退出
//! ```
//!
//! 第二条更致命：就算抢到连接，sidecar 一重启就把 worker 带崩。
//! **⇒ sidecar 的 worker 请求必须经壳转发**（就是本模块的 `kind:"call"` 那一路）。
//!
//! ## 协议（stdio 帧，与 worker 管道同构）
//!
//! ```text
//! 帧 = [4 字节大端 u32 长度][MessagePack payload]
//!
//! 握手  壳 → sidecar    { kind: "hello", token }
//!        sidecar → 壳    { kind: "ready", pid }
//!
//! 壳请 sidecar 干活（如 plugin:start）
//!        壳 → sidecar    { kind: "invoke", id, method, params }
//!        sidecar → 壳    { kind: "invoke-result", id, ok, result | error }
//!
//! sidecar 请壳转给 worker（读配置 / 写库 / 取会话）
//!        sidecar → 壳    { kind: "call", id, method, params }
//!        壳 → sidecar    { kind: "call-result", id, ok, result | error }
//!
//! sidecar 主动推事件（收到消息等，不过 worker）
//!        sidecar → 壳    { kind: "event", name, payload }
//! ```
//!
//! **两个方向的请求各有独立的 kind**，不共用 id 空间也不共用回包形态 ——
//! 一个字段搞混就会把「sidecar 问 worker 要数据」当成「壳调 sidecar 的结果」，
//! 表现为回包串台、await 永不返回。
//!
//! 为什么用 stdio 而不是命名管道：子进程的 stdin/stdout 天生独占、不需要命名协商、
//! 也不会和 worker 那条管道撞名。代价是 **sidecar 的 `console.log` 必须走 stderr**，
//! 一次误写 stdout 就能让帧头错位、之后所有回包都解不出来。
//!
//! ## 现在做到哪
//!
//! 桥本身（启动 / 握手 / 双向转发 / 崩溃检测 / 退出清理）。
//! 渠道运行时本体属于步骤 3；但桥必须先在，否则步骤 2/3 都是猜。

mod entry;
mod frame;
mod node_probe;
mod slot;
mod spawn;
mod stderr_level;

use std::time::Duration;

use crate::worker::log_line;

pub use slot::{install_idle_reclaimer, Slot};

/// `entry` 自己仍是私有模块；这里只把「实际用哪份 node」这一件事**公开给壳里的兄弟模块**
/// （T-625：`runtime_node::status()` 必须与 sidecar 用同一份判据，否则就回到
/// 「说没装、实际能用」那条老病根）。
pub(crate) use entry::{node_version_label, resolve_node_with_source};

// ───────────────────────── 壳句柄 ─────────────────────────

/// 壳的 `AppHandle`。
///
/// `dispatch_incoming` 要把 sidecar 推的事件转成 Tauri 事件发给渲染层，但它跑在
/// stdout 读循环里 —— 那条循环只管进程 IO，拿不到 `AppHandle`（`start()` 的签名
/// 里也没有，它只收 `worker`）。
///
/// 不为此改一长串签名：`Slot::ensure` → `start` → `spawn_stdout_loop` →
/// `dispatch_incoming` 每一层都要多带一个参数，而且 `channel.rs` 那四个
/// `runtime_*` 调用点也得跟着改。用一次性的全局存下来，在 `main.rs` setup 阶段
/// 注入 —— 应用生命周期内只有一个壳，这个前提是成立的。
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// 由 `main.rs` 在窗口创建后调用一次。重复调用无副作用。
pub fn attach_app(app: tauri::AppHandle) {
    if APP.set(app).is_err() {
        log_line("AppHandle 已注入过，忽略重复调用");
    }
}

fn app_handle() -> Option<tauri::AppHandle> {
    APP.get().cloned()
}

/// 壳调用 sidecar 的上限。最慢的是扫码登录（等人掏手机扫），
/// 给 5 分钟；再慢就是卡死，不该无限等。
const INVOKE_TIMEOUT: Duration = Duration::from_secs(300);

/// sidecar 请求转发给 worker 的上限。worker 自己也有一层超时（默认 180s），
/// 这里略宽一点点，让 worker 的超时先触发（那样能拿到 worker 的具体错误文案）。
const FORWARD_TIMEOUT: Duration = Duration::from_secs(200);

/// 握手超时。Node 冷启到能应答通常 300ms 内，给 15s 是给首次 `require` 一堆 SDK 留余量。
const READY_TIMEOUT: Duration = Duration::from_secs(15);

#[cfg(test)]
mod tests;
