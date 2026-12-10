//! 小时级后台巡检（需求 #14，**本仓独有**）。
//!
//! ## 为什么单独一个模块
//!
//! 上游不发布、不检查更新，巡检对它是纯负担 —— 所以这段代码**永远不会从同步里来**，
//! 必须在本仓永久保留。单列一个模块，同步冲突时一眼能看见它被动了没有
//! （见 `docs/upstream-sync-inventory.md` 的本仓独有清单）。
//!
//! ## 为什么非要有它
//!
//! 2.1.1 那份包的 `handleCheckForUpdates` 在 `available === true` 时什么都不做，
//! 按钮对那批用户已经失效，而**发新版救不了他们** —— bug 在他们本地那份代码里。
//! 唯一能穿透存量安装的路径是「不用点按钮就自己发现」，也就是这里。
//!
//! ## 静默是什么意思
//!
//! 巡检命中时 `update:available` 带 `silent: true`，渲染层 `App.tsx` L241 靠它
//! 拦住自动弹窗，只点亮顶栏图标。用户正在打字时被夺走光标，比不提示更烦。
//!
//! 所以这里**不能**复用 `update:check` 那条通道（它 `silent: false`），
//! 走的是 [`super::check::patrol`]。
//!
//! 注意 `silent` 不只影响「发现新版」，也影响**失败**：巡检拉不到清单时不广播
//! `update:error`（渲染层对 error 相位不查 silent，会直接弹窗），只记日志。
//!
//! ## 开关
//!
//! 设置页那个「启动时自动检查更新」开关写的是 `wishfulclaw-settings` 里的
//! `state.autoUpdateEnabled`（默认 `true`）。本模块每轮开跑前重新读一次，
//! 用户在设置里关掉之后下一轮就停 —— 不必重启应用。

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value as JsonValue;

use super::check::{configured_endpoint, patrol};
use super::manifest::release_page_url;

/// 巡检周期。沿用 1.x 的 6 小时（`docs/progress/v2-iter-34.md` L39，S-111）。
///
/// 比 1 小时省电，比 24 小时及时：用户一天里至少开机一次的话，
/// 最迟当天就会看到顶栏亮起。
const PATROL_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// 启动后第一轮巡检的延迟。
///
/// 不设成 0：开机瞬间壳要起 worker、建窗口、装剪贴板捕获、读运行时清单，
/// 这时候再挤一个网络请求进去只会让「双击图标到看见界面」更难等。
///
/// 也不设成小时级：那等于「今天开了机也看不到效果」，而巡检存在的意义正是
/// 让存量用户**不必点按钮**就能知道有新版本。三分钟足够让启动那一波操作落定，
/// 用户往往还在看首屏。
const FIRST_PATROL_DELAY: Duration = Duration::from_secs(3 * 60);

/// 渲染层 Zustand persist 的 name（`settings-store.ts:530`）。
///
/// 与 `memory_organization.rs` 的 `SETTINGS_STORAGE_KEY` 是同一个值 ——
/// 那不是巧合，是同一份设置表。抄错一个字就变成「永远读到默认值」，
/// 用户在界面上关掉开关，巡检完全无感。
const SETTINGS_STORAGE_KEY: &str = "wishfulclaw-settings";

/// 设置里那个键。缺失时默认开启（与 `settings-store.ts:362` 一致）。
const AUTO_UPDATE_KEY: &str = "autoUpdateEnabled";

/// 从设置表里判断要不要巡检。
///
/// 抽成纯函数是为了能测：调度循环本身要等 6 小时，而这里只需要一个 `JsonValue`。
///
/// 规则：
///
/// - 整个 `wishfulclaw-settings` 缺失（用户从没存过设置）⇒ 开。默认值和界面上
///   那个开关的初值都是开，不能因为「没存过」就当成用户主动关了。
/// - `state` 缺失或不是对象 ⇒ 开，同上。
/// - 键存在且是 `false` ⇒ 关。只有显式的 `false` 才算关，`null` / 其它类型
///   都当没写 —— 这种情况多半是别的版本的设置表串过来了，按默认走。
pub(super) fn auto_update_enabled(persisted: Option<&JsonValue>) -> bool {
    let Some(state) = persisted.and_then(|value| value.get("state")) else {
        return true;
    };
    match state.get(AUTO_UPDATE_KEY) {
        Some(JsonValue::Bool(false)) => false,
        _ => true,
    }
}

/// 每轮巡检开跑前重新读一次设置。
///
/// 单独拎出来是因为它要碰盘：循环里如果就地 `read_settings_map`，
/// 会让「读文件」和「要不要跑」两件事混在一个 `if` 里，不好测也不好读。
fn refresh_enabled(data_dir: &Path) -> bool {
    let map = crate::bridge::read_settings_map(data_dir);
    auto_update_enabled(map.get(SETTINGS_STORAGE_KEY))
}

/// 装巡检循环。
///
/// 用 `tauri::async_runtime::spawn` 而不是裸线程：循环体里要 `await` 网络请求，
/// 裸线程里没有运行时。每 6 小时只醒一次，占着执行器也无所谓。
pub fn install(app: tauri::AppHandle, data_dir: PathBuf) {
    let enabled = refresh_enabled(&data_dir);
    crate::log::log_from(
        "updater",
        &format!(
            "巡检已安装: enabled={enabled} 首轮延迟={}s 周期={}s",
            FIRST_PATROL_DELAY.as_secs(),
            PATROL_INTERVAL.as_secs()
        ),
    );

    tauri::async_runtime::spawn(async move {
        // 先睡再查：第一轮也不该抢启动那一波资源。
        tokio::time::sleep(FIRST_PATROL_DELAY).await;

        loop {
            // 每轮重读设置 —— 用户在界面上关掉之后，本轮之后的循环就停。
            // 不 break 而是 continue：用户可能又打开，那时不该要求重启应用。
            if !refresh_enabled(&data_dir) {
                crate::log::log_from("updater", "巡检跳过：设置里已关闭自动检查");
                tokio::time::sleep(PATROL_INTERVAL).await;
                continue;
            }

            match patrol_once(&app, &data_dir).await {
                PatrolOutcome::Found => {
                    // 发现新版后**只跳过本轮**，不能 `return`。
                    //
                    // 曾经写的是 `return`（停掉整个循环），错在：用户点「稍后」关掉
                    // 更新窗口后，这个安装就永远不再检查了 —— 不重启就再也收不到任何
                    // 新版信号，正好是需求 #14 要治的病。而且 `recheckLatest()`
                    // 只在用户主动点顶栏图标时触发，他不点就没人替他查。
                    //
                    // 停本轮的意义只是「刚广播完，别再为同一个版本拉一次清单和说明」；
                    // 下一个周期照常跑 —— 那时若用户已经装上，自然变 UpToDate。
                    crate::log::log_from("updater", "巡检发现新版本，已静默通告，本轮到此为止");
                }
                PatrolOutcome::UpToDate => {}
                PatrolOutcome::Skipped(reason) => {
                    crate::log::log_from("updater", &format!("巡检跳过：{reason}"));
                }
                PatrolOutcome::Failed(message) => {
                    // 网络抖一下不是事件，用户也不该被通知。留一行日志就够 ——
                    // 连日志都想省的话，「巡检从来没成功过」这种状态就没人能发现。
                    crate::log::log_from("updater", &format!("巡检失败（下轮再试）：{message}"));
                }
            }

            tokio::time::sleep(PATROL_INTERVAL).await;
        }
    });
}

/// 一轮巡检的结局。分支显式列出来，免得又把「失败」和「没更新」混成一种。
enum PatrolOutcome {
    /// 发现比当前新的版本，已经广播过了。
    Found,
    /// 远端就是当前版本。
    UpToDate,
    /// 这个构建没有更新源（dev 构建 / 没配 endpoint）。
    Skipped(String),
    /// 拉清单失败。下轮会再试。
    Failed(String),
}

async fn patrol_once(app: &tauri::AppHandle, _data_dir: &Path) -> PatrolOutcome {
    let current_version = app.package_info().version.to_string();
    let release_url = configured_endpoint(app)
        .as_deref()
        .map(release_page_url)
        .unwrap_or_default();

    // 直接调 `patrol`，不走 `update:check` —— 那条通道是「用户主动点」，
    // 命中时不带 `silent`，会弹窗抢焦点。
    let result = patrol(app, &current_version, &release_url).await;

    let success = result
        .get("success")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    if !success {
        let message = result
            .get("error")
            .and_then(JsonValue::as_str)
            .unwrap_or("未知错误")
            .to_string();
        return PatrolOutcome::Failed(message);
    }

    // `skipped` = 这个构建没有更新源，不是失败，也不该按「已是最新」记日志。
    if result
        .get("skipped")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
    {
        return PatrolOutcome::Skipped("当前构建没有更新源".to_string());
    }

    if result
        .get("available")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
    {
        return PatrolOutcome::Found;
    }

    PatrolOutcome::UpToDate
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_settings_means_enabled() {
        // 用户从没存过设置 —— 默认开，与界面上那个开关的初值一致。
        assert!(auto_update_enabled(None));
    }

    #[test]
    fn missing_state_means_enabled() {
        assert!(auto_update_enabled(Some(&json!({}))));
        assert!(auto_update_enabled(Some(&json!({ "state": null }))));
    }

    #[test]
    fn explicit_false_disables() {
        assert!(!auto_update_enabled(Some(
            &json!({ "state": { "autoUpdateEnabled": false } })
        )));
    }

    #[test]
    fn explicit_true_enables() {
        assert!(auto_update_enabled(Some(
            &json!({ "state": { "autoUpdateEnabled": true } })
        )));
    }

    #[test]
    fn wrong_type_falls_back_to_enabled() {
        // 别的版本的设置表串进来、或者被手工改坏了 —— 按默认走，
        // 不要因为一个读不懂的值就把巡检永久关掉。
        assert!(auto_update_enabled(Some(
            &json!({ "state": { "autoUpdateEnabled": "false" } })
        )));
        assert!(auto_update_enabled(Some(
            &json!({ "state": { "autoUpdateEnabled": 0 } })
        )));
        assert!(auto_update_enabled(Some(
            &json!({ "state": { "autoUpdateEnabled": null } })
        )));
    }

    /// legacy 包装（`settings_store.rs::read_settings` L106-109）：早期 Electron
    /// 版的 `general.json` 顶层直接就是 `{ state, version }`，读的时候会被塞进
    /// `__legacy__` 键下。真实用户升级上来就是这个形状。
    ///
    /// 那时设置**能读到但读错位置**，症状是「设置里关了自动检查，巡检照跑」。
    /// 这里钉住「只认 `wishfulclaw-settings` 下的 state」是**有意为之**：
    /// legacy 桶里的值是 1.x 的表结构，不与 2.x 共用语义，宁可重默认也不误关。
    #[test]
    fn legacy_wrapper_is_not_mistaken_for_settings() {
        let persisted = json!({
            "__legacy__": { "state": { "autoUpdateEnabled": false } }
        });
        // 没有顶层 `state` ⇒ 按默认开。这个断言记录的是「当前行为」，
        // 不是「理想行为」——若将来决定兼容 legacy，改这条测试并写明原因。
        assert!(auto_update_enabled(Some(&persisted)));
    }

    /// `USER_AGENT` 必须带产品名 —— 官网 nginx 按它把「应用内更新」和
    /// 「浏览器点直链」拆成两个来源（S-182）。巡检发的请求也走这条 UA，
    /// 所以巡检被计入「应用内更新」是对的：它确实是从应用里发出来的。
    #[test]
    fn user_agent_is_identifiable() {
        assert!(
            super::super::USER_AGENT.starts_with("WishfulClaw-Updater/"),
            "{}",
            super::super::USER_AGENT
        );
    }
}
