//! 应用更新（`update:*`，T-016 状态机 → T-190 真实现）。
//!
//! ## 为什么从「只做状态机」变成真实现
//!
//! 这版之前，四条 `update:*` 通道全部返回 `{ success: false, error: "…尚未实现" }`。
//! 渲染层 `use-app-updater.ts` 会把这份错误原样显示在更新面板里 —— 也就是「点更新永远报错」。
//! 那是有意为之的诚实占位，但它不是可用状态。
//!
//! 现在换成官方插件 `tauri-plugin-updater`：
//!
//! | 环节 | 谁负责 |
//! |---|---|
//! | 查 `latest.json`、比对版本 | 插件 `Updater::check` |
//! | 下载、minisign 签名校验 | 插件 `Update::download` |
//! | 启动 NSIS 安装器并静默重装 | 插件 `Update::install`（Windows 上装完自己退出） |
//! | 状态机、进度节流、事件广播 | **本模块** |
//!
//! 壳侧不重复实现发布系统，只做两件事：把插件的能力翻译成渲染层认得的那份快照，
//! 以及把下载进度按人眼能承受的频率推过去。
//!
//! ## 快照形状是渲染层的硬约束
//!
//! `applyStatus()` 把 `update:status` 的返回值**整份**写进 renderer state，不逐字段合并。
//! 少一个键就是 `undefined`，`update:available` 里少一个 `distribution` 就会渲染成
//! 「未知发行形态」。所以 `snapshot()` 的键集由 `status_snapshot_shape_is_complete` 钉死。
//!
//! ## 进度节流
//!
//! `Update::download` 的 `on_chunk` 是按 chunk 调的：70 MB 的包会有上千次回调。
//! 每次都 `emit` ⇒ 渲染层上千次 `setState` ⇒ 下载期间界面直接卡死。
//! 这里按 120 ms 节流，并且让 `percent` 单调不倒退 —— 渲染层那边注释写明了
//! 「Main 已经 clamp 并做过 monotonic 检查」，它信任我们。
//!
//! ## 分片
//!
//! | 文件 | 职责 |
//! |---|---|
//! | [`state`] | `UpdaterState` / `Inner` 状态机、进度记账、快照、锁工具 |
//! | [`check`] | `update:check`、事件出口、endpoint 反推、错误翻译 |
//! | [`transfer`] | `update:download` / `update:install` 两段生命周期 |

mod check;
mod state;
mod transfer;

pub use state::UpdaterState;

use serde_json::Value as JsonValue;
use tauri::AppHandle;

use check::{configured_endpoint, failure_result, release_page_url};
use state::{lock_arc, shared};

/// 返回 `None` 表示不归本模块管。
pub async fn handle(
    app: &AppHandle,
    channel: &str,
    _args: &rmpv::Value,
) -> Option<Result<JsonValue, String>> {
    // 前缀守卫，同 `git.rs` / `http.rs` 的教训（T-014）。
    if !channel.starts_with("update:") {
        return None;
    }

    let current_version = app.package_info().version.to_string();
    let release_url = configured_endpoint(app)
        .as_deref()
        .map(release_page_url)
        .unwrap_or_default();

    Some(match channel {
        "update:status" => {
            let state = shared(app);
            let guard = lock_arc(&state);
            Ok(guard.snapshot_json(&current_version))
        }
        "update:check" => Ok(check::check(app, &current_version, &release_url).await),
        "update:download" => Ok(transfer::start_download(app)),
        "update:install" => Ok(transfer::start_install(app)),
        // 未登记的其他 `update:*` 也走同一条路 —— 总比让它去猜 `update/xxx` 好。
        other => Ok(failure_result(format!("`{other}` 不是已知的更新通道"))),
    })
}

#[cfg(test)]
mod tests;
