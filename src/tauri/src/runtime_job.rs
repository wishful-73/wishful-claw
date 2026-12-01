//! 运行时任务的簿记：一次安装任务的状态快照、进度事件、取消标志。
//!
//! T-526 从 `runtime_node.rs` 拆出来，T-527 刀 3 又泛化成「槽」：Node 与 PowerShell 7
//! 各有自己的槽，**互不阻塞**（装 node 时不该挡住装 pwsh），也各自有独立的事件名
//! （`runtime-node:*` / `runtime-pwsh:*`），设置页两段各订阅自己那条。
//!
//! 同一个槽内**同时只允许一个任务**：两个任务写同一个 `<版本>/` 目录会互相拆台。
//!
//! 进度事件做了节流（`PROGRESS_INTERVAL`）：按块发会一秒钟上百条，渲染层光重渲染
//! 就把主线程压住。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value as JsonValue};

use crate::dist_fetch::CANCELLED;
use crate::events::emit_to_renderer;

/// 进度事件最小间隔。按块发会一秒上百条，渲染层光重渲染就把主线程压住。
pub(crate) const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// 一次安装任务的快照。`running` 单独一位是因为「最近一次结果」要留着给
/// 设置页显示，而「能不能再点一次」只看它。
#[derive(Clone)]
pub(crate) struct Snapshot {
    pub(crate) running: bool,
    pub(crate) stage: &'static str,
    pub(crate) version: String,
    pub(crate) received: u64,
    pub(crate) total: u64,
    pub(crate) message: String,
}

impl Snapshot {
    pub(crate) fn to_json(&self) -> JsonValue {
        json!({
            "running": self.running,
            "stage": self.stage,
            "version": self.version,
            "received": self.received,
            "total": self.total,
            "message": self.message,
        })
    }

    pub(crate) fn idle(stage: &'static str) -> Self {
        Self {
            running: false,
            stage,
            version: String::new(),
            received: 0,
            total: 0,
            message: String::new(),
        }
    }

    /// 失败 / 取消收尾用：带一句给人看的话。
    pub(crate) fn stopped(stage: &'static str, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            ..Self::idle(stage)
        }
    }
}

/// 一路运行时的任务槽。`kind` 同时是通道前缀与事件前缀（`runtime-node` / `runtime-pwsh`）。
pub(crate) struct Slot {
    kind: &'static str,
    pub(crate) job: Mutex<Option<Snapshot>>,
    pub(crate) cancel: AtomicBool,
}

impl Slot {
    pub(crate) const fn new(kind: &'static str) -> Self {
        Self {
            kind,
            job: Mutex::new(None),
            cancel: AtomicBool::new(false),
        }
    }

    fn progress_event(&self) -> String {
        format!("{}:progress", self.kind)
    }

    fn state_event(&self) -> String {
        format!("{}:state", self.kind)
    }

    /// 当前任务的 JSON 快照。锁被毒掉时给 `null` —— 这是诊断数据，不值得 panic。
    pub(crate) fn job_json(&self) -> JsonValue {
        match self.job.lock() {
            Ok(guard) => guard
                .as_ref()
                .map(|snapshot| snapshot.to_json())
                .unwrap_or(JsonValue::Null),
            Err(_) => JsonValue::Null,
        }
    }

    pub(crate) fn is_running(&self) -> bool {
        self.job
            .lock()
            .map(|guard| guard.as_ref().map(|s| s.running).unwrap_or(false))
            .unwrap_or(false)
    }

    /// 占槽。已经有任务在跑时返回当前快照（给人看的那份），调用方据此回 `busy`。
    pub(crate) fn begin(&self, version: String) -> Result<(), JsonValue> {
        let mut guard = match self.job.lock() {
            Ok(guard) => guard,
            Err(_) => return Err(JsonValue::Null),
        };
        if guard.as_ref().map(|s| s.running).unwrap_or(false) {
            return Err(guard
                .as_ref()
                .map(|s| s.to_json())
                .unwrap_or(JsonValue::Null));
        }
        self.cancel.store(false, Ordering::SeqCst);
        *guard = Some(Snapshot {
            running: true,
            stage: "resolving",
            version,
            received: 0,
            total: 0,
            message: String::new(),
        });
        Ok(())
    }

    /// 撤掉槽里的记录。卸载后用 —— 否则界面会「卸了还报旧版本」。
    pub(crate) fn clear(&self) {
        if let Ok(mut guard) = self.job.lock() {
            *guard = None;
        }
    }

    /// 收尾：写回快照 + 发进度 + 再发一条终止事件。
    ///
    /// 终止事件单独发是因为进度事件会被节流吞掉最后一条 —— 渲染层等的是「结束了」。
    pub(crate) async fn finish(&self, app: &tauri::AppHandle, snapshot: Snapshot) {
        let stage = snapshot.stage;
        let version = snapshot.version.clone();
        let message = snapshot.message.clone();
        let payload = snapshot.to_json();
        if let Ok(mut guard) = self.job.lock() {
            *guard = Some(snapshot);
        }
        self.emit(app, stage, &version, 0, 0, &message);
        emit_to_renderer(app, &self.state_event(), payload);
    }

    /// 更新当前任务的阶段（有任务才更新；没有就只发事件，不给无关的调用方造状态）。
    pub(crate) fn set_stage(
        &self,
        app: &tauri::AppHandle,
        stage: &'static str,
        version: &str,
        received: u64,
        total: u64,
        message: &str,
    ) {
        if let Ok(mut guard) = self.job.lock() {
            if let Some(snapshot) = guard.as_mut() {
                snapshot.stage = stage;
                snapshot.version = version.to_string();
                snapshot.received = received;
                snapshot.total = total;
                snapshot.message = message.to_string();
            }
        }
        self.emit(app, stage, version, received, total, message);
    }

    /// 取消检查。返回 `CANCELLED` 哨兵值，编排层拿它跟真错误分开。
    pub(crate) fn check_cancel(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::SeqCst) {
            Err(CANCELLED.to_string())
        } else {
            Ok(())
        }
    }

    /// 请求取消，返回「撤之前有没有任务在跑」。
    pub(crate) fn request_cancel(&self) -> bool {
        let running = self.is_running();
        if running {
            self.cancel.store(true, Ordering::SeqCst);
        }
        running
    }

    fn emit(
        &self,
        app: &tauri::AppHandle,
        stage: &str,
        version: &str,
        received: u64,
        total: u64,
        message: &str,
    ) {
        emit_to_renderer(
            app,
            &self.progress_event(),
            json!({
                "stage": stage,
                "version": version,
                "received": received,
                "total": total,
                "message": message,
            }),
        );
    }
}

/// Node 运行时（T-526）与 PowerShell 7 运行时（T-527）各一个槽。
pub(crate) static NODE: Slot = Slot::new("runtime-node");
pub(crate) static PWSH: Slot = Slot::new("runtime-pwsh");
