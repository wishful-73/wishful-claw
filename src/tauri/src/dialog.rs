//! 目录 / 文件选择对话框 —— 对应 Electron `src/main/ipc/misc-handlers.ts:144` 与
//! `dialog-handlers.ts:31`。
//!
//! 用 `tauri-plugin-dialog` 的阻塞式 API：渲染层这条调用本来就是「用户点了按钮，
//! 等选完再继续」，同步阻塞 worker 线程没有副作用（`bridge_invoke` 是 async，
//! Tauri 会把它放到线程池里跑，不占主线程）。
//!
//! 返回值形状必须逐字对齐 Electron —— 渲染层按字段名取值，少一个 `canceled`
//! 就会被当成「没取消但路径为空」。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::bridge::{map_get, map_str};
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

        // `fs:download-file-copy`（T-078）：把**已有文件**另存一份。
        //
        // 渲染层 `ImagePreview.tsx:83` 在用，走的是「大图不走 base64」那条路：
        // 图片超过 `fs:read-file-binary` 的体积上限时，先把原文件复制到用户选的位置，
        // 比把整张图塞进 IPC 更省内存。
        //
        // **旧实现没有这条的 handler**（`src/main` 零命中，只有渲染层声明），
        // 所以渲染层拿到 null 就回落到 base64 —— 即大图这条路一直是断的。
        "fs:download-file-copy" => Some(download_file_copy(app, args)),

        _ => None,
    }
}

/// `{ sourcePath, defaultName, filters? } -> { success } / { canceled } / { success: false, error }`
///
/// 三种返回值渲染层各有分支（`ImagePreview.tsx:88-90`）：
/// `canceled` → 当作用户取消；`success` → 完成；**其它一律当 null** → 回落 base64。
/// 所以「源文件不存在」必须回 `success: false` 而不是抛错 —— 抛错只会让 catch 吞掉，
/// 结果一样但白丢一条日志。
fn download_file_copy(app: &tauri::AppHandle, args: &MpValue) -> Result<JsonValue, String> {
    let source = map_str(args, "sourcePath").unwrap_or_default();
    if source.is_empty() {
        return Ok(json!({ "success": false, "error": "sourcePath is required" }));
    }
    let source_path = PathBuf::from(&source);

    // 源文件不在就**别弹框**：用户辛辛苦苦选完位置才失败，比直接回落 base64 糟得多。
    if !source_path.is_file() {
        return Ok(json!({ "success": false, "error": "Source file not found" }));
    }

    let default_name = map_str(args, "defaultName")
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| {
            source_path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default()
        });

    let mut builder = app.dialog().file().set_file_name(default_name);
    for (name, extensions) in parse_filters(args) {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter(name, &refs);
    }

    let Some(chosen) = builder.blocking_save_file() else {
        return Ok(json!({ "canceled": true }));
    };
    let target = PathBuf::from(chosen.to_string());

    match copy_into(&source_path, &target) {
        Ok(()) => Ok(json!({ "success": true, "path": target.to_string_lossy() })),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// 解析渲染层的 `filters`：`[{ name, extensions: [...] }]`。
///
/// 形状不对的条目**整条跳过**，不报错 —— 文件过滤器只是对话框里的下拉项，
/// 少了它用户照样能自己敲后缀，为它拒掉整次保存不值。
fn parse_filters(args: &MpValue) -> Vec<(String, Vec<String>)> {
    let Some(MpValue::Array(items)) = map_get(args, "filters") else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let name = map_str(item, "name")?;
            let MpValue::Array(raw) = map_get(item, "extensions")? else {
                return None;
            };
            let extensions: Vec<String> = raw
                .iter()
                .filter_map(|ext| ext.as_str().map(str::to_string))
                .collect();
            if extensions.is_empty() {
                return None;
            }
            Some((name, extensions))
        })
        .collect()
}

/// 把 `source` 复制到 `target`。**源和目标是同一个文件时什么都不做。**
///
/// 不是多余的防御：`std::fs::copy` 会以写模式打开目标（**先截断**），
/// 源=目标时等于把文件当场清空。而「另存为」时用户直接选中原文件是很自然的动作 ——
/// 不挡这一下，用户本想备份一张图，结果把它删了。
fn copy_into(source: &Path, target: &Path) -> Result<(), String> {
    if same_file(source, target) {
        return Ok(());
    }
    std::fs::copy(source, target).map(|_| ()).map_err(|e| e.to_string())
}

/// 是否同一个文件。先比 `canonicalize`（能吃掉 `./`、大小写、短路径），
/// 拿不到就退回字面比较 —— 目标文件还不存在时 `canonicalize` 必然失败，
/// 那种情况下它本来也不可能和源相同。
fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::json_to_mp;

    fn filters_args(value: JsonValue) -> MpValue {
        json_to_mp(&value)
    }

    #[test]
    fn parse_filters_reads_named_groups() {
        let args = filters_args(json!({
            "filters": [{ "name": "Images", "extensions": ["png", "jpg", "webp"] }]
        }));
        let filters = parse_filters(&args);
        assert_eq!(filters.len(), 1);
        assert_eq!(filters[0].0, "Images");
        assert_eq!(filters[0].1, vec!["png", "jpg", "webp"]);
    }

    #[test]
    fn parse_filters_skips_malformed_entries() {
        let args = filters_args(json!({
            "filters": [
                { "name": "ok", "extensions": ["png"] },
                { "extensions": ["png"] },
                { "name": "no-extensions" },
                { "name": "empty", "extensions": [] },
                "not-an-object"
            ]
        }));
        let filters = parse_filters(&args);
        assert_eq!(filters.len(), 1, "只留完整那一条，其余整条跳过");
        assert_eq!(filters[0].0, "ok");
    }

    #[test]
    fn parse_filters_without_key_is_empty() {
        assert!(parse_filters(&filters_args(json!({}))).is_empty());
        assert!(parse_filters(&filters_args(json!({ "filters": null }))).is_empty());
    }

    #[test]
    fn copy_into_leaves_source_intact_when_target_is_itself() {
        let dir = std::env::temp_dir().join("wishful-dialog-copy-same");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("photo.png");
        std::fs::write(&file, b"PNG-PAYLOAD").unwrap();

        // 关键回归：不挡这一下的话，fs::copy 会截断源文件
        copy_into(&file, &file).expect("同文件复制应视为成功");
        assert_eq!(
            std::fs::read(&file).unwrap(),
            b"PNG-PAYLOAD",
            "源=目标时绝不能截断"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_into_writes_new_file() {
        let dir = std::env::temp_dir().join("wishful-dialog-copy-new");
        let _ = std::fs::create_dir_all(&dir);
        let source = dir.join("a.png");
        let target = dir.join("b.png");
        std::fs::write(&source, b"DATA").unwrap();

        copy_into(&source, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"DATA");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
