//! 目录 / 文件选择对话框 —— 对应 Electron `src/main/ipc/misc-handlers.ts:144` 与
//! `dialog-handlers.ts:31`。
//!
//! 用 `tauri-plugin-dialog` 的阻塞式 API：渲染层这条调用本来就是「用户点了按钮，
//! 等选完再继续」，同步阻塞 worker 线程没有副作用（`bridge_invoke` 是 async，
//! Tauri 会把它放到线程池里跑，不占主线程）。
//!
//! 返回值形状必须逐字对齐 Electron —— 渲染层按字段名取值，少一个 `canceled`
//! 就会被当成「没取消但路径为空」。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::fs::{arg_bool, arg_str};

/// 处理三个选择类 channel。返回 `None` 表示不归本模块管。
pub fn handle(
    app: &tauri::AppHandle,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        // `{ multiSelections?: boolean } -> { canceled, path, paths }`
        "fs:select-file" => {
            let multi = arg_bool(args, "multiSelections").unwrap_or(false);
            let builder = app.dialog().file();
            // 多选不需要「模式开关」：`blocking_pick_files` 本身就是多选，
            // `blocking_pick_file` 是单选。2.8.x 没有 set_multiple_mode（试过，编译不过）。
            let result: Option<Vec<FilePath>> = if multi {
                builder.blocking_pick_files()
            } else {
                builder.blocking_pick_file().map(|one| vec![one])
            };
            Some(Ok(match result {
                Some(paths) => {
                    let list: Vec<String> = paths
                        .into_iter()
                        .map(|p| p.to_string())
                        .collect();
                    json!({
                        "canceled": false,
                        "path": list.first().cloned().unwrap_or_default(),
                        "paths": list,
                    })
                }
                None => json!({ "canceled": true, "path": "", "paths": [] }),
            }))
        }

        // `{ defaultPath?: string } -> { canceled, path? }`
        // 注意：取消时 Electron 返回的是**没有 path 字段**的对象（`path: undefined`），
        // 这里给 `null` 而不是 `""` —— 渲染层用 `?? ` 兜空值，两种都能吃。
        "fs:select-folder" => {
            let mut builder = app.dialog().file();
            if let Some(default_path) = arg_str(args, "defaultPath") {
                builder = builder.set_directory(default_path);
            }
            let result = builder.blocking_pick_folder();
            Some(Ok(match result {
                Some(path) => json!({
                    "canceled": false,
                    "path": path.to_string(),
                }),
                None => json!({ "canceled": true, "path": null }),
            }))
        }

        // `channels.ts:21` 声明了但 Electron 侧**没有对应 handler**（搜遍 main 也没找到）。
        // 壳侧补一个合理实现：保存对话框返回 `{ canceled, path }`。
        // 比让它掉进 guess_worker_method 猜成 `fs/select-save-file` 然后必然 404 要好。
        "fs:select-save-file" => {
            let mut builder = app.dialog().file();
            if let Some(default_path) = arg_str(args, "defaultPath") {
                builder = builder.set_directory(default_path);
            }
            if let Some(name) = arg_str(args, "defaultName") {
                builder = builder.set_file_name(name);
            }
            let result = builder.blocking_save_file();
            Some(Ok(match result {
                Some(path) => json!({
                    "canceled": false,
                    "path": path.to_string(),
                }),
                None => json!({ "canceled": true, "path": null }),
            }))
        }

        _ => None,
    }
}
