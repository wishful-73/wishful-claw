//! 外部文件拖入（T-200）。
//!
//! ## 为什么只能在壳侧接
//!
//! wry 在注册拖放处理器时会调 `SetAllowExternalDrop(false)`
//! （wry 0.57.1 `src/webview2/mod.rs:167`）。WebView2 一关掉外部拖放，
//! **页面层就再也收不到 `dragover` / `dragover` / `drop`** —— 渲染层现有的
//! `composer-editor-area.tsx:150-152` 那三个 DOM handler 一个都不会触发。
//!
//! 旧实现走的是 Electron 的 `webUtils.getPathForFile`：那是 Electron 打过补丁的
//! `DataTransfer`，能从 `File` 对象反查磁盘路径。WebView2 没有这个口子，
//! 原生 Chromium 出于安全模型也不暴露 `File` 的磁盘路径 —— 所以只能让壳自己
//! 接 OLE 拖放，把路径从「壳」递给「页面」。
//!
//! ## 事件协议
//!
//! | 事件 | payload | 时机 |
//! |---|---|---|
//! | `fs:drag-enter` | `{ paths, x, y }` | 文件刚被拖进窗口 |
//! | `fs:drag-over` | `{ x, y }` | 拖动中移动（节流 `OVER_THROTTLE_MS`） |
//! | `fs:drag-drop` | `{ paths, x, y }` | 松手 |
//! | `fs:drag-leave` | `null` | 拖出窗口 / 松手后 |
//!
//! 不带 `:msgpack` 后缀：走普通 JSON 通道（与 `launcher:reset` 同款），
//! 渲染层 `window.api.on` 直接可用，payload 不需要 msgpack 解码。
//!
//! ## 坐标
//!
//! `PhysicalPosition<f64>`，单位是**物理像素**、原点是窗口客户区左上角。
//! 渲染层判落点要除 `devicePixelRatio` 换成 CSS 像素。
//!
//! `Over` 必须节流：它随鼠标移动触发，不节流的话一次拖动能推几千条 IPC，
//! 而渲染层每次都要 `elementFromPoint`，主线程直接被拖垮。

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{Emitter, WebviewWindow, WindowEvent};

pub const EVENT_ENTER: &str = "fs:drag-enter";
pub const EVENT_OVER: &str = "fs:drag-over";
pub const EVENT_DROP: &str = "fs:drag-drop";
pub const EVENT_LEAVE: &str = "fs:drag-leave";

/// `fs:drag-over` 的最小间隔。
///
/// 80 ms ≈ 12 Hz，足够让高亮跟手；再密就是白烧 IPC 与 `elementFromPoint`。
const OVER_THROTTLE_MS: u64 = 80;

/// 上一次推 `fs:drag-over` 的物理时刻。
///
/// 进程级单例：一个主窗口拖动，不存在并发，`Mutex` 只是为了让
/// `on_window_event` 的 `'static + Send` 闭包能安全共享。
fn last_over_at() -> &'static Mutex<Option<Instant>> {
    static SLOT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// 在主窗口上装拖放转发。**只装一次** —— 重复 `on_window_event`
/// 会让每个拖放事件触发 N 次，页面收到 N 份同样的路径。
pub fn install(window: &WebviewWindow) {
    let handle = window.clone();
    window.on_window_event(move |event| {
        let WindowEvent::DragDrop(drag) = event else {
            return;
        };

        match drag {
            tauri::DragDropEvent::Enter { paths, position } => {
                // 新一次拖动的起点，重置节流闸，别让上一次的残留把第一帧吃掉
                if let Ok(mut slot) = last_over_at().lock() {
                    *slot = None;
                }
                let _ = handle.emit(
                    EVENT_ENTER,
                    json!({
                        "paths": to_strings(paths),
                        "x": position.x,
                        "y": position.y,
                    }),
                );
            }
            tauri::DragDropEvent::Over { position } => {
                let now = Instant::now();
                if let Ok(mut slot) = last_over_at().lock() {
                    let too_soon = slot
                        .map(|last| now.duration_since(last) < Duration::from_millis(OVER_THROTTLE_MS))
                        .unwrap_or(false);
                    if too_soon {
                        return;
                    }
                    *slot = Some(now);
                }
                let _ = handle.emit(
                    EVENT_OVER,
                    json!({ "x": position.x, "y": position.y }),
                );
            }
            tauri::DragDropEvent::Drop { paths, position } => {
                if let Ok(mut slot) = last_over_at().lock() {
                    *slot = None;
                }
                let _ = handle.emit(
                    EVENT_DROP,
                    json!({
                        "paths": to_strings(paths),
                        "x": position.x,
                        "y": position.y,
                    }),
                );
            }
            // wry 的 `Leave` 只有一种形态，不存在未来变体 —— 但枚举非
            // `#[non_exhaustive]` 与否是上游决定，这里用通配兜住更稳。
            _ => {
                if let Ok(mut slot) = last_over_at().lock() {
                    *slot = None;
                }
                let _ = handle.emit(EVENT_LEAVE, serde_json::Value::Null);
            }
        }
    });
}

/// `PathBuf` → 渲染层认的字符串。
///
/// 用 `to_string_lossy()` 而不是 `to_str().unwrap()`：路径里带非 UTF-8 字节
/// （老机器的 GBK 文件名）时不能整条拖放失效，宁可显示成替换字符让用户看见。
fn to_strings(paths: &[std::path::PathBuf]) -> Vec<String> {
    paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn paths_become_plain_strings() {
        let paths = vec![
            PathBuf::from(r"C:\Users\me\a.txt"),
            PathBuf::from(r"D:\项目\b.md"),
        ];
        assert_eq!(
            to_strings(&paths),
            vec![r"C:\Users\me\a.txt".to_string(), r"D:\项目\b.md".to_string()]
        );
    }

    /// 空切片不能 panic，也不能凭空造出空串 —— 渲染层靠 `length === 0` 判
    /// 「这次拖动没有可用路径」。
    #[test]
    fn empty_paths_stay_empty() {
        assert!(to_strings(&[]).is_empty());
    }
}
