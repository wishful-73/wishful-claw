//! 单实例锁与 worker 拉起（T-011 / T-044 / T-050 / T-086）。
//!
//! ## 为什么锁必须最先拿
//!
//! worker 一启动就打开 `index.db`。锁晚一步，库里就有两个写入者 ——
//! WAL 会被两个进程交替截断，症状是「偶发丢消息」，查起来极其费劲。
//!
//! ## 为什么事件要在这里转一手
//!
//! worker 用**事件**发上来的反向请求要一直 await 回执，而回执只能由壳以
//! `agent/reverse-response` **请求**送回。sink 必须在 worker 之前构造，
//! 所以先留一个槽、等 worker 起来回填。

use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use tauri::Emitter;

use crate::boot_window::reveal_main_window;
use crate::brand;
use crate::bridge;
use crate::data_dir::acquire_instance_lock;
use crate::events;
use crate::log;
use crate::reverse;
use crate::single_instance;
use crate::worker;

fn encode_mp_bin(value: &rmpv::Value) -> Option<serde_json::Value> {
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, value) {
        worker::log_line(&format!("事件重编码失败: {e}"));
        return None;
    }
    Some(serde_json::json!({
        "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
    }))
}

/// 拿单实例锁；拿不到就唤醒已有实例或弹错退出。
///
/// 这条路径上「失败」的正确表现是进程结束，不是在 `setup` 里冒泡 ——
/// 所以返回 `()` 而不是 `Result`。
pub fn claim_instance(app: &tauri::App, data_dir: &std::path::Path) {
if let Err(e) = acquire_instance_lock(&data_dir) {
    // ── T-086：能唤醒就唤醒，别弹错误框 ──
    //
    // 兄弟的实测路径：点 X → 窗口藏进托盘 → Win11 把图标收进溢出区
    // → 用户找不着 → 再双击 exe。原来这里直接弹「已被另一个壳实例占用」
    // 然后 exit(1)，观感就是「关了就再也打不开」。
    //
    // 锁失败有两种完全不同的原因，必须分开处理：
    //   ① 真有个活着的实例在跑 ⇒ 敲事件让它把窗口亮出来，然后自己安静退出；
    //   ② 事件敲不中 ⇒ 锁是崩溃残留（`process_alive` 那一套判定有盲区，
    //      比如 pid 被系统复用），仍然弹原来的错误框，让人能看见原因。
    // 判据用的是「事件在不在」，不是「锁文件在不在」—— 后者正好是被怀疑的对象。
    let event = single_instance::event_name(&data_dir);
    if single_instance::signal_existing(&event) {
        log::log_line(&format!("检测到已有实例，已请求其显示窗口（{event}），本进程退出"));
        std::process::exit(0);
    }

    log::log_line(&format!("启动中止: {e}"));
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    app.dialog()
        .message(e)
        .title(&format!("{} 无法启动", brand::WINDOW_TITLE))
        .kind(MessageDialogKind::Error)
        .blocking_show();
    std::process::exit(1);
}

// 拿到锁 ⇒ 本进程是唯一实例 ⇒ 起监听线程，等后续「双击 exe」的唤醒请求。
// 顺序不能反：先建事件再拿锁的话，两个实例会互相把对方的事件覆盖掉。
{
    let handle = app.handle().clone();
    single_instance::install_listener(single_instance::event_name(&data_dir), move || {
        log::log_line("收到二次启动唤醒请求");
        reveal_main_window(&handle);
    });
}

    // 拿到锁 ⇒ 本进程是唯一实例 ⇒ 起监听线程，等后续「双击 exe」的唤醒请求。
    // 顺序不能反：先建事件再拿锁的话，两个实例会互相把对方的事件覆盖掉。
    {
        let handle = app.handle().clone();
        single_instance::install_listener(single_instance::event_name(data_dir), move || {
            log::log_line("收到二次启动唤醒请求");
            reveal_main_window(&handle);
        });
    }
}

/// 起 worker 并把事件桥到 Tauri event。
///
/// 失败也要让窗口开出来：前端会显示「连接失败」，比黑屏强。
pub fn start(app: &tauri::App) -> Result<Arc<worker::Worker>, Box<dyn std::error::Error>> {
//
// 反向请求（browser / 桌面 / 审批 / 渲染端工具…）是 worker 用**事件**发上来的，
// 但 worker 会一直 await 回执，而回执只能由壳以 `agent/reverse-response`
// **请求**送回。sink 必须在 worker 之前构造，所以先留一个槽、等 worker 起来回填。
let worker_slot: Arc<OnceLock<Arc<worker::Worker>>> = Arc::new(OnceLock::new());
let slot_for_sink = Arc::clone(&worker_slot);

let handle = app.handle().clone();
let sink: worker::EventSink = Arc::new(move |event: String, frame: rmpv::Value, raw: &[u8]| {
    // `agent/stream` 必须原样送 MessagePack 字节：渲染层
    // `agent-stream-receiver.ts` 订阅 `agent:stream:msgpack`，拿到的就是
    // 原始字节，自己用 decodeMulti 拆 envelope（一次 IPC 可以拼多个）。
    // Tauri 的 event payload 只能是 JSON，所以包成 `{ __mpBin: base64 }`，
    // 由 shim 的 revive 在渲染层还原成 Uint8Array。
    //
    // T-050（2026-11-05）：直接用 `worker.rs` 递上来的**原始字节**，
    // 不再把 `frame` 重新 `write_value` 编码一遍。这条帧可以到十几 MB
    // （会话里攒了截图时），而 `dispatch` 已经为它跳过了解码整棵树 ——
    // 再编码回去就是纯白做。`frame` 在这条分支上按约定是 `Nil`。
    if event == "agent/stream" {
        let payload = serde_json::json!({
            "__mpBin": base64::engine::general_purpose::STANDARD.encode(raw)
        });
        if let Err(e) = handle.emit("agent:stream:msgpack", payload) {
            worker::log_line(&format!("emit agent:stream 失败: {e}"));
        }
        return;
    }

    // 反向请求必须回执，否则 worker 永久 await —— 见 reverse.rs。
    if event == "agent/reverse-request" {
        reverse::handle_reverse_request(&handle, &slot_for_sink, &frame);
        return;
    }

    // 事件留痕：Electron 侧靠主进程的分发表分发，壳这边全靠这几行日志判断
    // 「卡在哪一步」。stream 已经提前 return，这里频率很低，不会刷屏。
    worker::log_line(&format!("事件 {event}"));

    // 其余事件：worker 侧用 `/`（`global/task-changed`），渲染层订阅用
    // `:`（`global:task-changed`）—— 与 Electron 主进程的转发口径一致。
    //
    // ⚠️ 必须区分「MessagePack 事件」和「普通 JSON 事件」：
    // 渲染端 `ipcClient.on` 对名单内的 channel 会订阅 `xxx:msgpack` 并
    // **无条件按 MessagePack 解码**。发裸 JSON 它解不开，而且不报错 ——
    // 表现就是「实时推送全都不更新」。名单见 `events.rs`。
    let name = events::to_renderer_event(&event);
    let params = match &frame {
        rmpv::Value::Map(entries) => entries
            .iter()
            .find(|(k, _)| k.as_str() == Some("params"))
            .map(|(_, v)| v.clone())
            .unwrap_or_else(|| rmpv::Value::Map(vec![])),
        _ => rmpv::Value::Nil,
    };
    let payload = if events::is_messagepack_event(&event.replace('/', ":")) {
        match encode_mp_bin(&params) {
            Some(p) => p,
            None => return,
        }
    } else {
        bridge::mp_to_json(&params)
    };
    if let Err(e) = handle.emit(&name, payload) {
        worker::log_line(&format!("emit `{name}` 失败: {e}"));
    }
});

let worker = match worker::Worker::start(sink) {
    Ok(w) => {
        // 回填给 sink：反向请求回执要用它发 `agent/reverse-response`。
        let _ = worker_slot.set(Arc::clone(&w));
        worker::log_line("worker 就绪");
        w
    }
    Err(e) => {
        // 起不来也要把窗口开出来 —— 前端会显示连接失败，
        // 比一个黑屏没有任何信息强。
        worker::log_line(&format!("worker 启动失败: {e}"));
        return Err(Box::new(std::io::Error::other(e)));
    }
};
    Ok(worker)
}
