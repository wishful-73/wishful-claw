//! T-640 刀 3：主窗口**等渲染层首帧就绪再显示**。
//!
//! ## 为什么改这个默认行为
//!
//! 原来窗口一建出来就可见（`boot_window::create` 里 `.visible(!hidden_start)`）。
//! WebView2 冷启动要先把 bundle 拉下来、React 挂上去才有第一帧，这段时间用户看到的
//! 就是一块纯白板 —— 和「程序坏了」没有区别。2026-12-11 老大对 T-640 拍板走根治路线，
//! 所以改成：窗口先藏，渲染层报「首帧就绪」再 `show()`。
//!
//! ## 谁按哪个键
//!
//! - 渲染层：`main.tsx` 挂载完第一个 DOM 节点、跨过两帧后调 `renderer_ready`。
//! - 壳：本模块收命令 → `boot_window::reveal_main_window`（托盘/唤醒也走它，逻辑只有一份）。
//! - 兜底：`READY_TIMEOUT_SECS` 内没收到命令就把窗口亮出来。**不能无限等** ——
//!   渲染层真挂了（chunk 404、语法错误）时窗口永远不出现，用户只能去任务管理器杀进程，
//!   比白屏更难受。
//!
//! `--hidden`（开机自启那条）不参与这套：它本来就不该显示，收到命令也只记一行日志。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::Manager;

use crate::boot_window;
use crate::log;

/// 等渲染层打招呼的上限（秒）。选 12 是因为打卡实测：冷启动首帧最慢一次 4.6 s
/// （机械盘 + 首次解压 webview 缓存），留两倍余量；再长用户已经在怀疑程序没起来了。
const READY_TIMEOUT_SECS: u64 = 12;

/// 首帧门。`revealed` 保证「命令」与「超时兜底」谁先到都只显示一次。
pub struct Gate {
    hidden_start: bool,
    revealed: AtomicBool,
}

impl Gate {
    fn reveal(&self, app: &tauri::AppHandle, reason: &str) {
        if self.hidden_start {
            // 自启那条：窗口就该藏着，别因为渲染层打了个招呼就弹出来。
            log::log_line(&format!("首帧门：{reason}，但本次是隐藏启动，保持隐藏"));
            return;
        }
        // swap 返回 true 说明别人已经显示过 —— 重复 show 会让窗口重新抢焦点。
        if self.revealed.swap(true, Ordering::SeqCst) {
            return;
        }
        boot_window::reveal_main_window(app);
        log::log_line(&format!("首帧门：{reason}，主窗口已显示"));
    }
}

/// 在 `boot_window::create` **之后**调用一次：装上状态并起超时兜底的看门狗线程。
pub fn install(app: &tauri::AppHandle, hidden_start: bool) {
    app.manage(Gate {
        hidden_start,
        revealed: AtomicBool::new(false),
    });

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(READY_TIMEOUT_SECS));
        let Some(gate) = handle.try_state::<Gate>() else {
            return;
        };
        if gate.hidden_start || gate.revealed.load(Ordering::SeqCst) {
            return;
        }
        log::log_line(&format!(
            "首帧门：{} 秒内没等到渲染层就绪，先显示窗口（此时可能是白屏）",
            READY_TIMEOUT_SECS
        ));
        gate.reveal(&handle, "渲染层就绪超时兜底");
    });
}

/// 渲染层首帧就绪。命令行必须是 `renderer_ready`（Tauri 不做驼峰转换）。
#[tauri::command]
pub fn renderer_ready(app: tauri::AppHandle, gate: tauri::State<'_, Gate>) {
    gate.reveal(&app, "渲染层首帧就绪");
}
