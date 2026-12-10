//! 应用更新（`update:*`，T-016 状态机 → T-190 真实现 → 刀 4 自写发布链）。
//!
//! ## 谁负责什么
//!
//! | 环节 | 谁负责 |
//! |---|---|
//! | 查 `latest.yml`、比对版本 | [`manifest`] 解析 + [`check`] |
//! | 下载、`sha512` 校验 | [`transfer::transfer`]（边下边摘要；差分在 [`diff`]） |
//! | 启动 NSIS 安装器、退出自身 | [`transfer`]（`/S /UPDATE /R`） |
//! | 状态机、进度节流、事件广播 | [`state`] |
//!
//! 壳侧不依赖 `tauri-plugin-updater`：那个插件把清单格式（`latest.json`）、
//! 签名体系（minisign）和下载安装绑在一起，而本仓要和官网下载目录共用一份
//! `latest.yml`，也不需要在自动更新里做第二套签名，安装器本身已签。
//!
//! ## 快照形状是渲染层的硬约束
//!
//! `applyStatus()` 把 `update:status` 的返回值**整份**写进 renderer state，不逐字段合并。
//! 少一个键就是 `undefined`，`update:available` 里少一个 `distribution` 就会渲染成
//! 「未知发行形态」。所以 `snapshot()` 的键集由 `status_snapshot_shape_is_complete` 钉死。
//!
//! ## 进度节流
//!
//! 下载按 chunk 循环，70 MB 的包会有上千轮。每轮都 `emit` ⇒ 渲染层上千次 `setState`
//! ⇒ 下载期间界面直接卡死。这里按 120 ms 节流，并且让 `percent` 单调不倒退 ——
//! 渲染层那边注释写明了「Main 已经 clamp 并做过 monotonic 检查」，它信任我们。
//!
//! ## 分片
//!
//! | 文件 | 职责 |
//! |---|---|
//! | [`state`] | `UpdaterState` / `Inner` 状态机、进度记账、快照、锁工具 |
//! | [`manifest`] | `latest.yml` 解析、版本比较、地址组装（纯函数，带单测） |
//! | [`check`] | `update:check`、巡检入口、事件出口、endpoint 反推、清单错误翻译 |
//! | [`patrol`] | 小时级后台巡检（**本仓独有**，需求 #14）：设置开关、周期、静默通告 |
//! | [`transfer`] | `update:download` / `update:install` 两段生命周期 |

mod blockmap;
mod check;
mod diff;
mod manifest;
mod patrol;
mod state;
mod transfer;

pub use state::UpdaterState;

/// 更新链请求的 `User-Agent`。
///
/// 存在理由不是防盗链，是**统计要分得开**：官网 nginx 按 UA 把「安装包被下载」
/// 拆成两个来源（应用内自动更新 / 浏览器点直链，S-182）。1.x 靠 `electron-updater`
/// 这个字串认人，2.0 起壳自己发请求，不带这个值的话 nginx 只能看到 `reqwest/0.x`，
/// 于是「应用内更新了多少次」这个数直接从统计里消失。
///
/// 取值固定为 `<产品名>-Updater/<版本>`，服务器侧判据从 `electron-updater` 改到
/// `WishfulClaw-Updater`（nginx snippet 不在本仓，发版时同步一次）。
pub(super) const USER_AGENT: &str = concat!("WishfulClaw-Updater/", env!("CARGO_PKG_VERSION"));

/// 对外暴露「装巡检」—— 只是个转发，存在的意义是让 `boot_services` 不必
/// 知道巡检长在哪个子模块里。
pub fn install_patrol(app: tauri::AppHandle, data_dir: std::path::PathBuf) {
    patrol::install(app, data_dir);
}

use serde_json::Value as JsonValue;
use tauri::AppHandle;

use check::{configured_endpoint, failure_result};
use manifest::release_page_url;
use state::{lock_arc, shared};/// 返回 `None` 表示不归本模块管。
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
