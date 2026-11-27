//! 文件系统能力 —— 对应 Electron `src/main/ipc/fs-handlers.ts` + `misc-handlers.ts` 的 fs 段。
//!
//! 为什么必须由壳自己做：worker 侧**没有注册任何 `fs/*` 方法**（全仓 247 个注册方法里
//! 一个 `fs/` 前缀都没有）。所以这些 channel 转发给 worker 必然 404，只能在这里实现。
//!
//! 两个文件监听通道（`fs:dir-changed` / `fs:file-changed`）不是请求-响应，而是壳
//! **主动推事件**给渲染端。它们登记在 `messagepack-channel-routing.ts` 的
//! `MESSAGEPACK_EVENT_CHANNELS` 里，所以推出去的 payload 必须是 `{__mpBin}`，
//! 由 `api-shim.js` 的 `revive` 还原成 `Uint8Array` —— 和 `reverse.rs` 同一套路子。
//!
//! 语义一律照抄 Electron 侧，包括那些「看起来像 bug」的行为：
//! - `fs:read-file` 读不到 / 是目录时返回**空字符串**而不是报错；
//! - `fs:list-dir` 失败返回**空数组**；
//! - `fs:stat-path` 失败返回 **null**。
//! 这些是渲染层 `Array.isArray` / 空值判断依赖的形状，改成报错会让界面直接崩。

mod args;
mod basic;
mod binary;
mod document;
mod search;
mod watch;

// `dialog.rs` 也用这两个抽参数（弹窗参数形状与 fs 一致）
pub(crate) use args::{arg_bool, arg_str};
pub use watch::{handle_watch, Watchers};

use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;

use basic::{delete_path, list_dir, mkdir, move_path, read_file, stat_path, write_file};
use binary::{read_file_binary, write_file_binary};
use document::{default_chat_working_folder, list_desktop_directories, read_document, trash_path};
use search::{glob, grep, search_files};

// ───────────────────────── 请求-响应通道 ─────────────────────────

/// 处理一个 fs / shell 文件相关 channel。返回 `None` 表示不归本模块管。
pub fn handle(channel: &str, args: &MpValue) -> Option<Result<JsonValue, String>> {
    let result = match channel {
        // `fs:read-file` / `fs:read-text-file-lines` 在 Electron 侧是两个 handler，
        // 但行为**完全一致**（都是读全文返回字符串）。区别只在于后者读失败返回 null、
        // 前者返回空串 —— 这点差异必须保留，渲染层对二者的空值判断不同。
        "fs:read-file" => Ok(read_file(args, "")),
        "fs:read-text-file-lines" => Ok(read_file(args, "null")),

        "fs:write-file" => write_file(args),
        "fs:stat-path" => Ok(stat_path(args)),
        "fs:list-dir" => Ok(list_dir(args)),
        "fs:mkdir" => mkdir(args),
        "fs:delete" => delete_path(args),
        "fs:move" => move_path(args),
        "fs:read-file-binary" => Ok(read_file_binary(args)),
        "fs:write-file-binary" => write_file_binary(args),
        "fs:glob" => Ok(glob(args)),
        "fs:grep" => Ok(grep(args)),
        "fs:search-files" => search_files(args),
        "fs:default-chat-working-folder" => Ok(default_chat_working_folder()),
        "fs:read-document" => Ok(read_document(args)),

        // 桌面目录列表：工作目录选择器用（`dialog-handlers.ts:51`）
        "fs:list-desktop-directories" => Ok(list_desktop_directories()),

        "shell:trashPath" => trash_path(args),
        // Electron 侧 `shell:openWithApp` 实际忽略 appId，直接走系统默认程序（`misc-handlers.ts:136`）
        "shell:openWithApp" => crate::bridge::open_path_value(args),

        _ => return None,
    };
    Some(result)
}

#[cfg(test)]
mod tests;
