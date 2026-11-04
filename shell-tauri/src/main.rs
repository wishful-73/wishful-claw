// WishfulClaw Tauri 2 壳 —— 真实应用入口。
//
// 与 experiments/tauri-shell 的区别：那个是验证样张，只放测试页；
// 这个加载主仓真实的 React 前端，并把 window.api 桥到同一个 C# worker。
//
// 启动顺序：判定 dev → 起 C# worker → 连 named pipe → 建主窗口并注入 shim。
//
// dev/生产的分界线与 Electron 侧一致（`app.isPackaged` 的等价物）：
//   debug 构建，或显式 `WISHFUL_CLAW_SHELL_DEV=1`  ⇒ dev
//   release 构建                                  ⇒ 生产
// dev 用的是 `.wishful-claw-dev`，跟 electron-vite dev 那份库是同一条数据链路，
// 所以两套壳可以交替打开同一个开发库，互不污染生产。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod reverse;
mod worker;

use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use bridge::AppState;
use tauri::{Emitter, Manager};

/// 数据目录名。与 `src/shared/data-dir.ts` / `project-dir.ts` 保持字面一致。
const DATA_DIR_NAME: &str = ".wishful-claw";
const DEV_DATA_DIR_NAME: &str = ".wishful-claw-dev";

fn main() {
    let is_dev = resolve_is_dev();
    let project_dir = if is_dev { DEV_DATA_DIR_NAME } else { DATA_DIR_NAME };

    // worker 继承本进程环境（`Command` 默认继承），所以在这里设一次就够 ——
    // Electron 侧也是把这两个变量塞进 spawn 的 env，C# 一个字都不用改。
    if is_dev {
        if std::env::var("WISHFULCLAW_DATA_DIR").is_err() {
            if let Some(home) = home_dir() {
                std::env::set_var("WISHFULCLAW_DATA_DIR", home.join(DEV_DATA_DIR_NAME));
            }
        }
        if std::env::var("WISHFULCLAW_PROJECT_DIR").is_err() {
            std::env::set_var("WISHFULCLAW_PROJECT_DIR", DEV_DATA_DIR_NAME);
        }
    }
    if std::env::var("WISHFUL_CLAW_LOG_LEVEL").is_err() {
        // 与 Electron 一致：dev 用 info，打包版用 warn
        std::env::set_var("WISHFUL_CLAW_LOG_LEVEL", if is_dev { "info" } else { "warn" });
    }

    worker::log_line(&format!(
        "模式: {}，项目数据目录: {}，全局数据目录: {}",
        if is_dev { "dev" } else { "生产" },
        project_dir,
        std::env::var("WISHFULCLAW_DATA_DIR").unwrap_or_else(|_| "(worker 默认)".into())
    ));

    let dev_url = std::env::var("WISHFUL_CLAW_DEV_URL").ok().filter(|v| !v.trim().is_empty());

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![bridge::bridge_invoke])
        .setup(move |app| {
            // ── 1. 起 worker，把事件转成 Tauri event 推给前端 ──
            //
            // 反向请求（browser / 桌面 / 审批 / 渲染端工具…）是 worker 用**事件**发上来的，
            // 但 worker 会一直 await 回执，而回执只能由壳以 `agent/reverse-response`
            // **请求**送回。sink 必须在 worker 之前构造，所以先留一个槽、等 worker 起来回填。
            let worker_slot: Arc<OnceLock<Arc<worker::Worker>>> = Arc::new(OnceLock::new());
            let slot_for_sink = Arc::clone(&worker_slot);

            let handle = app.handle().clone();
            let sink: worker::EventSink = Arc::new(move |event: String, frame: rmpv::Value| {
                // `agent/stream` 必须原样送 MessagePack 字节：渲染层
                // `agent-stream-receiver.ts` 订阅 `agent:stream:msgpack`，拿到的就是
                // 原始字节，自己用 decodeMulti 拆 envelope（一次 IPC 可以拼多个）。
                // Tauri 的 event payload 只能是 JSON，所以包成 `{ __mpBin: base64 }`，
                // 由 shim 的 revive 在渲染层还原成 Uint8Array。
                if event == "agent/stream" {
                    let mut bytes = Vec::new();
                    if let Err(e) = rmpv::encode::write_value(&mut bytes, &frame) {
                        worker::log_line(&format!("agent/stream 重编码失败: {e}"));
                        return;
                    }
                    let payload = serde_json::json!({
                        "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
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
                let name = event.replace('/', ":");
                let params = match &frame {
                    rmpv::Value::Map(entries) => entries
                        .iter()
                        .find(|(k, _)| k.as_str() == Some("params"))
                        .map(|(_, v)| v.clone())
                        .unwrap_or_else(|| rmpv::Value::Map(vec![])),
                    _ => rmpv::Value::Nil,
                };
                let payload = bridge::mp_to_json(&params);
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
            app.manage(AppState {
                worker,
                is_dev,
                project_dir: project_dir.to_string(),
                data_dir: resolve_data_dir(is_dev),
                reverse: reverse::ReversePending::new(),
            });

            // ── 2. 主窗口：无系统边框，标题栏由前端 TitleBar 自己画 ──
            let url = match dev_url.as_deref() {
                Some(u) => tauri::WebviewUrl::External(
                    u.parse().map_err(|e| format!("WISHFUL_CLAW_DEV_URL 非法: {e}"))?,
                ),
                None => tauri::WebviewUrl::App("index.html".into()),
            };

            let shim = include_str!("../shim/api-shim.js")
                .replace("__WISHFUL_PROJECT_DIR__", project_dir)
                .replace("__WISHFUL_IS_DEV__", if is_dev { "true" } else { "false" });

            let window = tauri::WebviewWindowBuilder::new(app, "main", url)
                .title("心相智能助手")
                .inner_size(1440.0, 940.0)
                .min_inner_size(960.0, 640.0)
                // 居中放置：不指定位置时 Windows 会把窗口丢在左上角
                .center()
                // 前端自带 TitleBar + WindowControls（Electron 侧是 frame: false），
                // 留着系统边框就是多一层窗体头。
                .decorations(false)
                .initialization_script(&shim)
                .build()?;

            // ── 3. 最大化状态变化推给前端，驱动 WindowControls 的图标切换 ──
            let emitter = window.clone();
            window.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Resized(_)) {
                    if let Ok(maximized) = emitter.is_maximized() {
                        let _ = emitter.emit("window:maximized", maximized);
                    }
                }
            });

            worker::log_line("主窗口已创建");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri 启动失败");
}

// ───────────────────────── 反向请求 ─────────────────────────
//
// worker → 壳的反向请求分三路（渲染端 / 主进程 method / 桌面控制），全部落在
// `reverse.rs`；本文件只负责把事件转过去。为什么必须保证回执，见那个文件的模块注释。

/// debug 构建即 dev；release 构建可用环境变量强制成 dev（做灰度验证时用）。
fn resolve_is_dev() -> bool {
    if cfg!(debug_assertions) {
        return true;
    }
    matches!(
        std::env::var("WISHFUL_CLAW_SHELL_DEV").as_deref(),
        Ok("1") | Ok("true")
    )
}

/// 数据目录绝对路径。环境变量优先（main 里 dev 模式已经设过一次），
/// 否则回落 `%USERPROFILE%\.wishful-claw[-dev]`。settings / ai-provider 这些
/// 落盘能力都挂在这下面，必须与 Electron 侧同一份，否则两套壳读到两套配置。
fn resolve_data_dir(is_dev: bool) -> std::path::PathBuf {
    if let Some(dir) = std::env::var_os("WISHFULCLAW_DATA_DIR") {
        return std::path::PathBuf::from(dir);
    }
    let name = if is_dev {
        DEV_DATA_DIR_NAME
    } else {
        DATA_DIR_NAME
    };
    home_dir()
        .map(|home| home.join(name))
        .unwrap_or_else(|| std::path::PathBuf::from(name))
}

fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}
