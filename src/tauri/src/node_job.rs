//! Node 运行时任务的簿记：一次安装任务的状态快照、进度事件、取消标志（T-526 拆分）。
//!
//! 从 `runtime_node.rs` 拆出来的原因还是那道 500 行门禁：那边管「通道 + 编排」，
//! 这边管「这个任务现在到哪一步了」。两者唯一的共享物就是这里的 `JOB` / `CANCEL`
//! 两个进程级 static —— 同时只允许一个任务，因为两个任务写同一个 `<版本>/`
//! 目录会互相拆台。
//!
//! 进度事件做了节流（`PROGRESS_INTERVAL`）：按块发会一秒钟上百条，渲染层光重渲染
//! 就把主线程压住。

use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value as JsonValue};

use crate::events::emit_to_renderer;
use crate::node_fetch::CANCELLED;

/// 进度事件名。渲染层订阅 `runtime-node:progress`（见 `events.rs` 的命名规则，
/// 这条不在 `MESSAGEPACK_EVENTS` 里，走裸 JSON）。
const PROGRESS_EVENT: &str = "runtime-node:progress";

/// 进度事件最小间隔。按块发会一秒上百条，渲染层光重渲染就把主线程压住。
pub(crate) const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// 一次安装任务的快照。`running` 单独一位是因为「最近一次结果」要留着给
/// 设置页/市场显示，而「能不能再点一次」只看它。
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
}

/// 进程级任务槽。**同时只允许一个**：两个任务写同一个 `<version>/` 目录会互相拆台。
pub(crate) static JOB: Mutex<Option<Snapshot>> = Mutex::new(None);
pub(crate) static CANCEL: AtomicBool = AtomicBool::new(false);

/// 当前任务的 JSON 快照。锁被毒掉时给 `null` —— 这是诊断数据，不值得 panic。
pub(crate) fn job_json() -> JsonValue {
    match JOB.lock() {
        Ok(guard) => guard
            .as_ref()
            .map(|snapshot| snapshot.to_json())
            .unwrap_or(JsonValue::Null),
        Err(_) => JsonValue::Null,
    }
}

/// 收尾：写回快照 + 发进度 + 再发一条终止事件。
///
/// 终止事件单独发是因为进度事件会被节流吞掉最后一条 —— 渲染层等的是「结束了」。
pub(crate) async fn finish(app: &tauri::AppHandle, snapshot: Snapshot) {
    let stage = snapshot.stage;
    let version = snapshot.version.clone();
    let message = snapshot.message.clone();
    let payload = snapshot.to_json();
    if let Ok(mut guard) = JOB.lock() {
        *guard = Some(snapshot);
    }
    emit(app, stage, &version, 0, 0, &message);
    emit_to_renderer(app, "runtime-node:state", payload);
}

/// 更新当前任务的阶段（有任务才更新；没有就只发事件，不给无关的调用方造状态）。
pub(crate) fn set_stage(
    app: &tauri::AppHandle,
    stage: &'static str,
    version: &str,
    received: u64,
    total: u64,
    message: &str,
) {
    if let Ok(mut guard) = JOB.lock() {
        if let Some(snapshot) = guard.as_mut() {
            snapshot.stage = stage;
            snapshot.version = version.to_string();
            snapshot.received = received;
            snapshot.total = total;
            snapshot.message = message.to_string();
        }
    }
    emit(app, stage, version, received, total, message);
}

/// 取消检查。返回 `CANCELLED` 哨兵值，编排层拿它跟真错误分开。
pub(crate) fn check_cancel() -> Result<(), String> {
    if CANCEL.load(std::sync::atomic::Ordering::SeqCst) {
        Err(CANCELLED.to_string())
    } else {
        Ok(())
    }
}

fn emit(
    app: &tauri::AppHandle,
    stage: &str,
    version: &str,
    received: u64,
    total: u64,
    message: &str,
) {
    emit_to_renderer(
        app,
        PROGRESS_EVENT,
        json!({
            "stage": stage,
            "version": version,
            "received": received,
            "total": total,
            "message": message,
        }),
    );
}
