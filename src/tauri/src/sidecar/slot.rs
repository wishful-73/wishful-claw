//! sidecar 的**懒启动槽**与空闲回收（T-191）。
//!
//! ## 为什么懒启动
//!
//! 渠道是「配了才用」的功能，而兄弟的痛点是内存。常驻一个 Node 进程就是白给
//! 40–60 MB。所以 `AppState` 里只放这个空槽，第一次真正需要运行时才 fork。
//!
//! ## 「看一眼」不算「干活」
//!
//! [`Slot::current`] **不刷新** `last_used` —— 它是 `plugin:status` 的轮询入口。
//! 若把看一眼也算活跃，界面每 2 秒轮询一次就永远不让回收，等于又变回常驻。
//! 真正的干活入口显式调 [`Slot::touch`]。
//!
//! ## 回收前必须问一遍 `sidecar/activity`（T-380）
//!
//! 渠道是长连接（Telegram polling / 飞书 webhook / 微信长链），进程一杀就掉线。
//! 而「有没有活跃渠道」只有 sidecar 自己知道。**只保护 `running`，不保护 `error`** ——
//! `error` 表示启动失败，不持有连接；把它算活跃会让一个配错凭证的渠道永久占着 60 MB。
//!
//! T-380 把这条判据扩到了 sidecar 名下的**全部长连接**：SSH 连接、MCP 子进程、
//! Cordis 插件容器（加上渠道共四域）。它们和渠道一样「进程一杀就全没」，却因为
//! 不在名单里而被当成空闲。回包口径见 [`activity_is_busy`]。
//!
//! T-632：终端已搬到 worker 的 C# ConPTY，sidecar 不再持有 pty，`terminals`
//! 也从活跃度判据里去掉 —— 只看剩下的四域。
//!
//! ## 问不到 ≠ 没在用（2026-12-11）
//!
//! 原来「两条路都问不到 ⇒ 按空闲回收」，理由是「卡死的进程不该永远占 60 MB」。
//! 但回收的代价被低估了：渠道的 `running` 是 sidecar **内存里的状态**，进程一死
//! 重起后读回来是 `stopped`，**不会自动重连** —— 用户不手动点一次「启用」，
//! 微信/飞书那条线就一直静默地收不到消息。一次帧层抖动就换这个下场，不划算。
//!
//! 所以改成「连续 [`UNKNOWN_STREAK_LIMIT`] 轮问不到才认定卡死」。落盘时间戳不动，
//! 中间轮次只是不回收：真卡死最多多占 3 分钟内存，抖一下则一次都不误杀。

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::worker::{log_line, Worker};

use super::entry::{resolve_entry, resolve_node_with_source, NodeSource};
use super::spawn::{start, Sidecar};

/// 当前时刻的毫秒数（from UNIX_EPOCH），供空闲回收判时用（T-191）。
///
/// 拿不到系统时间时返回 `0` —— 调用方把 `0` 解释成「从未使用」，
/// 效果是「本轮判为不急」，不会误杀进程。
pub(super) fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `sidecar/channels` 的回包里有没有 `status == "running"` 的渠道（T-191）。
///
/// 回包形状（`runtime.mjs:602`）：`[{ id, type, name, enabled, status }]`。
/// 状态取值只有 `running | stopped | error`（`channel-manager.ts:104`）。
/// 只认 `running`：`error` 是启动失败，不持连接。
pub(super) fn channels_have_running(result: &MpValue) -> bool {
    let Some(items) = result.as_array() else {
        return false;
    };
    items.iter().any(|item| {
        let Some(fields) = item.as_map() else {
            return false;
        };
        fields.iter().any(|(key, value)| {
            key.as_str() == Some("status") && value.as_str() == Some("running")
        })
    })
}

/// `sidecar/activity` 的回包里有没有任何一项长连接还活着（T-380）。
///
/// 回包形状：`{ channels, sshSessions, mcpServers, extensions }`，值都是数字。
/// **任意一项 > 0 就算「在用」**：
///
/// - `sshSessions` —— 已认证的 ssh2 连接或正在重连的会话，掉了要重连；
/// - `mcpServers` —— stdio 子进程，杀了成孤儿；
/// - `extensions` —— Cordis 容器，杀了等于把插件卸了；
/// - `channels`   —— T-191 原有那一条，语义不变。
///
/// 缺的键、非数字、负数一律按 0 —— 回包是跨进程来的，不能假定形状。
///
/// `terminals` 已不在名单里（T-632）：pty 现在活在 worker 里，sidecar 的计数
/// 恒为 0；即便老 sidecar 回包里带着这个键，也不该再拿它保活。
pub(super) fn activity_is_busy(result: &MpValue) -> bool {
    const KEYS: [&str; 4] = ["channels", "sshSessions", "mcpServers", "extensions"];
    let Some(fields) = result.as_map() else {
        return false;
    };
    fields.iter().any(|(key, value)| {
        let Some(name) = key.as_str() else {
            return false;
        };
        if !KEYS.contains(&name) {
            return false;
        };
        let count = value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|n| u64::try_from(n).ok()))
            .unwrap_or(0);
        count > 0
    })
}

/// 一次「活跃度问询」的三种结局。
///
/// 以前只有两态（busy / 不 busy），于是「问不到」被默默当成「不 busy」。
/// 把第三种结局显式写出来，是为了让「问不到时怎么处理」成为一个**能单独读、
/// 能单独测**的决定，而不是藏在 `match` 的一个 `None => false` 里。
pub(super) enum Liveness {
    /// 有长连接活着（渠道 / 终端 / SSH / MCP / 插件容器任一）。
    Busy,
    /// 问到了，且确确实实什么都没在跑。
    Idle,
    /// 两条路都没问出结论（帧层故障、进程半死）。**不等于空闲**。
    Unknown,
}

/// 连续多少轮「问不到」才认定卡死。
///
/// 一轮是 [`IDLE_CHECK_INTERVAL`]（60 秒）⇒ 3 轮 = 3 分钟。取 3 而不是 1：
/// 单次 IPC 抖动很常见，而误杀的代价是一条断掉的渠道线；取 3 而不是 10：
/// 真卡死的进程多占 3 分钟 60 MB 可以接受，久了就是白占。
pub(super) const UNKNOWN_STREAK_LIMIT: u32 = 3;

/// 这次该不该回收。纯函数 —— 单测直接打这里，不用起真 sidecar。
///
/// `unknown_streak` 是**含本次在内**的连续不明次数。
pub(super) enum Reclaim {
    /// 保留（活着，或不明但还没到上限）。
    Keep,
    /// 回收。
    Yes,
}

pub(super) fn decide_reclaim(verdict: &Liveness, unknown_streak: u32) -> Reclaim {
    match verdict {
        Liveness::Busy => Reclaim::Keep,
        Liveness::Idle => Reclaim::Yes,
        Liveness::Unknown if unknown_streak >= UNKNOWN_STREAK_LIMIT => Reclaim::Yes,
        Liveness::Unknown => Reclaim::Keep,
    }
}

// ───────────────────────────── 懒启动槽 ─────────────────────────────

/// sidecar 的「按需拉起」槽位（决策 1：懒启动 + 空闲退出）。
///
/// 为什么是懒启动而不是随壳启动：渠道是「配了才用」的功能，而兄弟的痛点是内存。
/// 常驻一个 Node 进程就是白给 40–60 MB。所以 `AppState` 里只放这个空槽，
/// 第一次真正需要运行时（诊断探针 / 将来点「启动渠道」）才 fork。
///
/// 为什么用 `tokio::sync::Mutex` 而不是 `std::sync::Mutex`：`ensure` 里要
/// `await start()`（握手最长 15s）。用同步锁在 await 期间持锁会卡住整个 runtime 线程，
/// 而且 `MutexGuard` 不是 `Send`，根本编译不过。
///
/// ## 「空闲退出」怎么实现（T-191）
///
/// 这里只放时间戳，回收动作在 [`Slot::reclaim_if_idle`] 里，由 `main.rs` 的后台
/// timer 定期调。**注意 [`Slot::current`] 不刷新时间戳** —— 它是「看一眼」
/// （`plugin:status` 的轮询），不是「干活」。若把看一眼也算活跃，界面每 2 秒轮询
/// 一次就永远不让回收，等于又变回常驻。真正的干活入口显式调 [`Slot::touch`]。
pub struct Slot {
    current: tokio::sync::Mutex<Option<Arc<Sidecar>>>,
    /// 最近一次「真正干活」的时刻（毫秒 from UNIX_EPOCH）。`0` = 从没用过。
    last_used: AtomicU64,
    /// 连续多少轮「活跃度问不到」。判定卡死用，问到结论就归零。
    ///
    /// 不落盘、不跨进程：它只服务一次回收决策，壳重启后从 0 开始是对的。
    unknown_streak: AtomicU32,
}

impl Default for Slot {
    fn default() -> Self {
        Self::new()
    }
}

impl Slot {
    pub fn new() -> Self {
        Self {
            current: tokio::sync::Mutex::new(None),
            last_used: AtomicU64::new(0),
            unknown_streak: AtomicU32::new(0),
        }
    }

    /// 记一次「真正干活」（T-191）。见 [`Slot`] 文档里为什么 `current()` 不调它。
    pub fn touch(&self) {
        self.last_used.store(now_millis(), Ordering::SeqCst);
    }

    /// 距离上次干活的毫秒数。`0`（从没用过）返回 `u64::MAX` ——
    /// 没拉起来过就谈不上「空闲」，让调用方一律判为「不急」。
    pub(super) fn idle_millis(&self) -> u64 {
        match self.last_used.load(Ordering::SeqCst) {
            0 => u64::MAX,
            last => now_millis().saturating_sub(last),
        }
    }

    /// 拿到一个就绪的 sidecar，没有就起一个。
    ///
    /// 持锁贯穿整个启动过程是**故意的**：并发调用应该排队等第一个启动完，
    /// 而不是各起一个进程（两个 sidecar 抢同一个渠道账号必然打架）。
    pub async fn ensure(&self, worker: Arc<Worker>) -> Result<Arc<Sidecar>, String> {
        let mut guard = self.current.lock().await;

        if let Some(existing) = guard.as_ref() {
            if existing.is_ready() {
                self.touch();
                return Ok(Arc::clone(existing));
            }
            // 槽里有但没就绪 ⇒ 上次崩了。清干净再起，别让它留着占位。
            log_line("sidecar 槽里是已死的实例，回收后重启");
            if let Some(dead) = guard.take() {
                dead.shutdown().await;
            }
        }

        let started = start(worker).await?;
        *guard = Some(Arc::clone(&started));
        self.touch();
        Ok(started)
    }

    /// 已就绪的实例，没有则 `None`。**不会**触发启动 —— 诊断用。
    ///
    /// **也不刷新 `last_used`**（T-191）：`plugin:status` 走这条路，而它是
    /// 界面轮询出来的「看一眼」。若算作活跃，回收永远不会触发。
    pub async fn current(&self) -> Option<Arc<Sidecar>> {
        self.current
            .lock()
            .await
            .as_ref()
            .filter(|s| s.is_ready())
            .map(Arc::clone)
    }

    /// 空闲回收（T-191）：超过 `idle_limit` 没有任何「真正干活」就停掉进程。
    ///
    /// 返回 `true` 表示这次真回收了。
    ///
    /// ## 为什么必须问一遍 `sidecar/channels`
    ///
    /// 渠道是长连接（Telegram polling / 飞书 webhook / 微信长链），进程一杀就掉线。
    /// 而「有没有活跃渠道」只有 sidecar 自己知道。所以只要还有 `running` 的渠道，
    /// 这次回收就放弃，并把时间戳推后 —— 长连接本身就是「在用」。
    ///
    /// **只保护 `running`，不保护 `error`**：`error` 表示启动失败（token 错/网络不通），
    /// 不持有连接。若把 `error` 也算活跃，一个配错凭证的渠道能让 sidecar 永不回收 ——
    /// 那正好是这个需求要修的病。
    pub async fn reclaim_if_idle(&self, idle_limit: Duration) -> bool {
        if self.idle_millis() < idle_limit.as_millis() as u64 {
            return false;
        }

        // 先做一次不看锁的快速判断：槽空就没得回收。
        // 真正取用还是要在锁里做，避免和 ensure 打架。
        let mut guard = self.current.lock().await;
        let Some(existing) = guard.as_ref().map(Arc::clone) else {
            return false;
        };

        // 拿到锁之后再看一次时间戳 —— 期间可能刚有 touch。
        if self.idle_millis() < idle_limit.as_millis() as u64 {
            return false;
        }

        // 槽里是已死的实例：`current()` 看不见它、`ensure()` 要等下次真调用才清，
        // 这里顺手收掉。它的 `invoke` 必然失败，不能拿去问渠道状态。
        if !existing.is_ready() {
            log_line("sidecar 已退出（未就绪），回收槽位");
            self.unknown_streak.store(0, Ordering::SeqCst);
            *guard = None;
            drop(guard);
            existing.shutdown().await;
            return true;
        }

        // T-380：判据从「只看渠道」扩成「五个域任意一项有活物」。
        //
        // 原来只问 `sidecar/channels`，而终端 pty / SSH 连接 / MCP 子进程 /
        // Cordis 插件容器同样是长连接，进程一杀就全没 —— 于是一个**正挂着终端**
        // 的 sidecar 会被当空闲回收，用户看到的就是「终端还挂着呢，它怎么死了」。
        //
        // `Liveness::Busy` = 有长连接；`Idle` = 问到了，真没人用；
        // `Unknown` = 两条路都问不出来。**不再把 Unknown 当成 Idle** ——
        // 渠道的 running 活在 sidecar 内存里，误杀一次就是一条静默断掉的线。
        // 具体几轮才认定卡死，见 [`decide_reclaim`]。
        let verdict = match existing.invoke("sidecar/activity", MpValue::Map(vec![])).await {
            Ok(result) if activity_is_busy(&result) => Liveness::Busy,
            Ok(_) => Liveness::Idle,
            // 兼容回退：壳更新了、sidecar 的 dist 还是旧的，这时 `sidecar/activity` 不存在。
            // 退回旧判据，行为不会比改之前更糟。
            Err(error) => {
                log_line(&format!(
                    "sidecar/activity 不可用（{error}），回退到渠道判据"
                ));
                match existing.invoke("sidecar/channels", MpValue::Map(vec![])).await {
                    Ok(result) if channels_have_running(&result) => Liveness::Busy,
                    Ok(_) => Liveness::Idle,
                    Err(error) => {
                        log_line(&format!("空闲回收前查询活跃度失败：{error}"));
                        Liveness::Unknown
                    }
                }
            }
        };

        // 连续不明次数：只有 Unknown 累加，一旦问出结论就归零。
        let streak = if matches!(verdict, Liveness::Unknown) {
            self.unknown_streak.fetch_add(1, Ordering::SeqCst) + 1
        } else {
            self.unknown_streak.store(0, Ordering::SeqCst);
            0
        };

        match decide_reclaim(&verdict, streak) {
            Reclaim::Keep => {
                if matches!(verdict, Liveness::Busy) {
                    // 活物本身就是「在用」，把倒计时推后。
                    self.touch();
                } else {
                    // Unknown 但还没到上限：**刻意不 touch**，让下一轮继续判。
                    // 真卡死的进程就该在这条路上被数到第 3 轮然后收掉。
                    log_line(&format!(
                        "活跃度不明（连续 {streak}/{UNKNOWN_STREAK_LIMIT} 轮），本轮不回收"
                    ));
                }
                return false;
            }
            Reclaim::Yes => {
                if matches!(verdict, Liveness::Unknown) {
                    log_line(&format!(
                        "活跃度连续 {streak} 轮不明，判定卡死，回收进程"
                    ));
                } else {
                    log_line("sidecar 空闲超时，回收进程");
                }
            }
        }

        self.unknown_streak.store(0, Ordering::SeqCst);
        *guard = None;
        drop(guard);
        existing.shutdown().await;
        true
    }

    /// 应用退出时调用。
    pub async fn shutdown(&self) {
        if let Some(sidecar) = self.current.lock().await.take() {
            sidecar.shutdown().await;
        }
    }

    pub async fn status_json(&self) -> JsonValue {
        // T-564：除了“是哪一份”，还要说清“从哪一顺位拿的”。
        // T-564 定案（§5）：全落空时不再拿字面量 `node` 兜底，而是如实报「未准备」。
        let resolved = resolve_node_with_source();
        let node = resolved
            .as_ref()
            .map(|(path, _)| path.clone())
            .unwrap_or_default();
        let node_source = resolved
            .as_ref()
            .map(|(_, source)| source.label())
            .unwrap_or("未准备（点一键准备）");
        let node_ready = resolved.is_some();
        let node_from_local_install = resolved
            .as_ref()
            .map_or(false, |(_, source)| *source == NodeSource::LocalInstalled);
        let current = self.current.lock().await;
        match current.as_ref() {
            Some(sidecar) => json!({
                "running": sidecar.is_ready(),
                "pid": sidecar.pid(),
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": node,
                "nodeSource": node_source,
                "nodeReady": node_ready,
                "nodeFromLocalInstall": node_from_local_install,
            }),
            None => json!({
                "running": false,
                "pid": 0,
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": node,
                "nodeSource": node_source,
                "nodeReady": node_ready,
                "nodeFromLocalInstall": node_from_local_install,
            }),
        }
    }
}

// ───────────────────────── 空闲回收（T-191）─────────────────────────

/// 多久没「真正干活」就收掉 sidecar。
///
/// 10 分钟的取舍：渠道是「人在用」的功能，10 分钟没有任何发消息动作基本就是走了；
/// 但又不能太短 —— 用户切去干别的活再回来，不该重新等一次冷启动（约 0.5s）。
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// 检查间隔。比 `IDLE_TIMEOUT` 小一个数量级，回收延迟最多一分钟，代价可忽略。
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// 起一个后台循环，定期回收空闲的 sidecar（T-191）。
///
/// 只做一件事：调 [`Slot::reclaim_if_idle`]。槽为空 / 没到阈值时它自己会立刻返回，
/// 所以这个循环在不用渠道的应用里几乎零成本。
pub fn install_idle_reclaimer(slot: Arc<Slot>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_CHECK_INTERVAL).await;
            slot.reclaim_if_idle(IDLE_TIMEOUT).await;
        }
    });
}
