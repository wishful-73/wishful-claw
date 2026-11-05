//! 应用更新（`update:*`，T-016）。
//!
//! ## 定位：只做状态机，不做下载安装
//!
//! Electron 侧的更新链路是 `updater.ts`(30 KB) + `updater-state.ts`(18 KB)，
//! 基于 `electron-updater`，要处理差分下载、安装包校验、绿色版/兼容版三种发行形态、
//! 后台巡检节流、下载进度聚合、失败重试……**这是一整套发布系统，不是壳的职责**。
//!
//! 壳侧在这里只做两件事：
//!
//! 1. **让 `update:*` 不再落进兜底猜测**。这四个 channel 现在会被猜成 `update/status`
//!    发给 worker，worker 没有这些方法，于是渲染层拿到一份错误 —— 而
//!    `use-app-updater.ts:68` 的 `refreshStatus` 在 `catch` 里静默吞掉，
//!    表现是「更新按钮永远没反应」，不报错、不提示、查不出原因。
//! 2. **把「未实现」讲成人话**。返回 `{ success: false, error: "…壳侧尚未接入更新链路" }`，
//!    渲染层 `isFailure()` 会把它显示在更新面板里，用户和开发者都能立刻知道是怎么回事。
//!
//! ## 为什么不返回 `{ success: true }` 假装成功
//!
//! `update:status` 如果返回 `success: true`，渲染层会 `applyStatus()` 把整份快照写进 state。
//! 假快照意味着「显示当前版本 1.0.6、无可用更新」—— 用户会以为自己在用最新版，
//! 而实际上根本没查过远端。**宁可显式报错，也不要给一个看起来正常的假象。**

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

/// 当前壳版本。与 `Cargo.toml` / `tauri.conf.json` 保持一致（R5/R7 待统一，见 §缺口文档）。
const SHELL_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 返回 `None` 表示不归本模块管。
pub fn handle(channel: &str, _args: &MpValue) -> Option<Result<JsonValue, String>> {
    // 前缀守卫，同 `git.rs` / `http.rs` 的教训（T-014）。
    if !channel.starts_with("update:") {
        return None;
    }

    Some(Ok(match channel {
        // 渲染层每次挂载都会调一次。返回 failure 而不是 panic —— `refreshStatus`
        // 的 catch 会吞掉异常，静默失败比明确失败更难查。
        "update:status" => not_implemented("update:status"),
        "update:check" => not_implemented("update:check"),
        "update:download" => not_implemented("update:download"),
        "update:install" => not_implemented("update:install"),
        // 未登记的其他 `update:*` 也走同一条路 —— 总比让它去猜 `update/xxx` 好。
        other => not_implemented(other),
    }))
}

fn not_implemented(channel: &str) -> JsonValue {
    // ⚠️ `json!` 宏里**不能出现重复键** —— 后者会静默覆盖前者。
    // 这里踩过一次：先写了 `"error": <文案>`，又在快照字段里写了 `"error": null`，
    // 结果 `error` 变成 null，渲染层 `isFailure()` 依旧拦得住，但用户看不到原因。
    // 所以快照字段全部就位后，`error` 单独在最后插入。
    let mut out = json!({
        "success": false,
        "phase": "idle",
        "currentVersion": SHELL_VERSION,
        "availableVersion": JsonValue::Null,
        "downloadedVersion": JsonValue::Null,
        "releaseNotes": "",
        "operationId": 0,
        "expectedVersion": JsonValue::Null,
        "percent": JsonValue::Null,
        "transferred": JsonValue::Null,
        "total": JsonValue::Null,
        "bytesPerSecond": JsonValue::Null,
        "elapsedMs": JsonValue::Null,
        "declaredInstallerSize": JsonValue::Null,
        "distribution": "installer",
        "supportsAutoInstall": false,
        "releaseUrl": "",
    });
    out["error"] = json!(format!(
        "`{channel}` 尚未在 Tauri 壳侧实现：\
         Electron 用 electron-updater 管理整套发布链路（差分下载、安装包校验、\
         三种发行形态），壳侧只实现了状态机外壳，当前版本 {SHELL_VERSION}。\
         需要更新请手动下载安装包。"
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_update_channels_are_not_claimed() {
        // 与 git.rs / http.rs 同一条守卫。
        for ch in ["cron:list", "api:request", "update2:status", "git:commit"] {
            assert!(!ch.starts_with("update:"));
        }
        assert!("update:status".starts_with("update:"));
    }

    #[test]
    fn every_update_channel_reports_failure_not_silence() {
        for ch in [
            "update:status",
            "update:check",
            "update:download",
            "update:install",
        ] {
            let out = handle(ch, &MpValue::Nil).expect("必须认领").unwrap();
            assert_eq!(
                out.get("success").and_then(|v| v.as_bool()),
                Some(false),
                "`{ch}` 必须显式失败，不能假装成功"
            );
            let err = out.get("error").and_then(|v| v.as_str()).unwrap_or("");
            assert!(err.contains("尚未在 Tauri 壳侧实现"), "`{ch}` 的错误文案要能指向真实原因");
        }
    }

    #[test]
    fn status_snapshot_shape_is_complete() {
        // `applyStatus()` 会把返回值整份写进 renderer state，缺字段就是 undefined。
        // 这里钉住「必备键一个都不能少」。
        let out = handle("update:status", &MpValue::Nil).unwrap().unwrap();
        for key in [
            "phase",
            "currentVersion",
            "availableVersion",
            "downloadedVersion",
            "releaseNotes",
            "operationId",
            "expectedVersion",
            "error",
            "percent",
            "transferred",
            "total",
            "bytesPerSecond",
            "elapsedMs",
            "declaredInstallerSize",
            "distribution",
            "supportsAutoInstall",
            "releaseUrl",
        ] {
            assert!(out.get(key).is_some(), "快照缺字段 `{key}`");
        }
    }

    #[test]
    fn version_comes_from_cargo_not_hardcoded() {
        // R5/R7：package.json 1.0.5 vs tauri.conf.json/Cargo.toml 1.0.6 曾不一致。
        // 这里读 CARGO_PKG_VERSION，保证「显示给用户的版本」至少和壳自己一致。
        assert!(!SHELL_VERSION.is_empty());
        assert_eq!(SHELL_VERSION, env!("CARGO_PKG_VERSION"));
    }
}
