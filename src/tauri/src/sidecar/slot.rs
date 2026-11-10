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
//! ## 回收前必须问一遍 `sidecar/channels`
//!
//! 渠道是长连接（Telegram polling / 飞书 webhook / 微信长链），进程一杀就掉线。
//! 而「有没有活跃渠道」只有 sidecar 自己知道。**只保护 `running`，不保护 `error`** ——
//! `error` 表示启动失败，不持有连接；把它算活跃会让一个配错凭证的渠道永久占着 60 MB。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::worker::{log_line, Worker};

use super::entry::{resolve_entry, resolve_node};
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
            *guard = None;
            drop(guard);
            existing.shutdown().await;
            return true;
        }

        let keep = match existing
            .invoke("sidecar/channels", MpValue::Map(vec![]))
            .await
        {
            Ok(result) => channels_have_running(&result),
            // 问不出来：可能是进程正处在半死状态。别用「保留」来掩盖 ——
            // 那样一个卡死的进程会永远占着 60 MB。回收，让下次 ensure 重起。
            Err(error) => {
                log_line(&format!("空闲回收前查询渠道状态失败，按空闲处理：{error}"));
                false
            }
        };

        if keep {
            // 长连接本身就是「在用」，把倒计时推后。
            self.touch();
            return false;
        }

        log_line("sidecar 空闲超时，回收进程");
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
        let current = self.current.lock().await;
        match current.as_ref() {
            Some(sidecar) => json!({
                "running": sidecar.is_ready(),
                "pid": sidecar.pid(),
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": resolve_node(),
            }),
            None => json!({
                "running": false,
                "pid": 0,
                "entry": resolve_entry().map(|p| p.to_string_lossy().to_string()),
                "node": resolve_node(),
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
