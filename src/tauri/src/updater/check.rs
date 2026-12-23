//! 事件出口 + 查询：`update:check` 与它在渲染层的契约。
//!
//! ## 检查更新读什么
//!
//! 读一份 `latest.yml`（本地发布清单，见 [`super::manifest`]），自己比对版本。
//! 不再依赖 `tauri-plugin-updater`：那份插件把清单格式（`latest.json`）、
//! 签名体系（minisign）和下载安装三件事绑死在一起，而本仓的发布产物要和
//! 官网下载目录共用一份 `latest.yml` —— 换个清单格式要连签名密钥一起换，
//! 代价远大于自己写这 200 行。

use std::time::Duration;

use serde_json::{json, Value as JsonValue};
use tauri::AppHandle;

use super::manifest::{self, ReleaseManifest};
use super::state::{lock_arc, shared, DISTRIBUTION_INSTALLER};

/// 拉清单的超时。清单只有几百字节，5 秒已经够宽松；再长就是在替断网用户
/// 干等，界面上的「检查更新」按钮会一直转。
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn emit(app: &AppHandle, event: &str, payload: JsonValue) {
    // 统一走事件出口：update:* 不在 MessagePack 名单内，所以按裸名 + 裸 JSON 发出，
    // 与渲染层 `window.api.on` 的订阅名正好对上。
    crate::events::emit_to_renderer(app, event, payload);
}

pub(super) fn emit_error(app: &AppHandle, message: &str) {
    emit(app, "update:error", json!({ "error": message }));
}

/// 读 `tauri.conf.json` 的 `plugins.updater.endpoints[0]`。
///
/// 键名仍是 `plugins.updater`：那是 Tauri 的配置位置，本仓只借这个位置存清单地址，
/// 不再挂 `tauri-plugin-updater`（配置里的 `pubkey` 已删，见刀 4 记录）。
pub(super) fn configured_endpoint(app: &AppHandle) -> Option<String> {
    let plugins = &app.config().plugins.0;
    let updater = plugins.get("updater")?;
    let endpoints = updater.get("endpoints")?.as_array()?;
    endpoints
        .first()?
        .as_str()
        .map(str::to_string)
        .filter(|url| !url.trim().is_empty())
}

/// 226 行 remarks：`update:check` 在开发构建里直接跳过。
///
/// dev 壳的版本号是 2.0.0，正式版也是 2.0.0 —— 查了也永远「没有更新」。
/// 更要紧的是：开发时每点一次更新面板就发一次真实网络请求，调样式调十次就发十次。
fn is_dev_build() -> bool {
    tauri::is_dev()
}

pub(super) fn skipped_result(current_version: &str, release_url: &str) -> JsonValue {
    json!({
        "success": true,
        "available": false,
        "currentVersion": current_version,
        "latestVersion": JsonValue::Null,
        "skipped": true,
        "distribution": DISTRIBUTION_INSTALLER,
        "supportsAutoInstall": true,
        "releaseUrl": release_url,
    })
}

pub(super) fn failure_result(error: impl Into<String>) -> JsonValue {
    json!({
        "success": false,
        "error": error.into(),
    })
}

/// 拉一份清单文本。
///
/// 单独拎出来是为了让 `check()` 里的错误处理只有一层：这里返回「人话」，
/// 上层负责广播和落状态，不重复翻译。
async fn fetch_text(endpoint: &str, what: &str) -> Result<String, String> {
    let client = crate::http::build_client().map_err(|err| format!("检查更新失败：{err}"))?;
    let response = client
        .get(endpoint)
        .header(reqwest::header::USER_AGENT, super::USER_AGENT)
        .timeout(MANIFEST_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("连不上更新服务器：{err}"))?;

    let status = response.status();
    if status.as_u16() == 404 {
        return Err(format!("更新服务器上还没有{what}"));
    }
    if !status.is_success() {
        return Err(format!("更新服务器返回 HTTP {status}"));
    }

    response
        .text()
        .await
        .map_err(|err| format!("读{what}失败：{err}"))
}

/// 拉更新说明。
///
/// 拿不到就当没有 —— 说明是装饰（用户已经知道「有新版本」并且能下能装），
/// 为一个 404 让整次检查变红不划算。但要走 `log_line()` 留痕，否则发版时
/// 忘了传说明文件永远发现不了。
async fn fetch_release_notes(endpoint: &str, release: &ReleaseManifest) -> String {
    let Some(name) = release.release_notes_file.as_deref() else {
        return String::new();
    };
    let url = manifest::resolve_url(endpoint, name);
    match fetch_text(&url, "更新说明").await {
        Ok(text) => text.trim().to_string(),
        Err(message) => {
            crate::worker::log_line(&format!("更新说明拉取失败（{url}）：{message}"));
            String::new()
        }
    }
}

/// 把当前状态打成「发现新版本」并广播。
///
/// `silent` 决定这轮发现要不要打扰用户：
///
/// - `false` = 用户主动点的「检查更新」。要立刻弹窗，用户就等着看结果。
/// - `true` = 后台巡检。只点亮顶栏图标（`use-app-updater.ts` 把 `payload.silent`
///   写进 `silentAnnounce`，`App.tsx` L241 靠它拦住自动弹窗）。巡检时用户多半
///   正在干别的事，抢焦点比不提示更烦。
///
/// 状态写入两条路完全一致 —— 差别只在事件 payload 的那一个布尔值。
fn announce(
    app: &AppHandle,
    current_version: &str,
    release: ReleaseManifest,
    notes: String,
    page: String,
    silent: bool,
) -> JsonValue {
    let new_version = release.version.clone();
    let page = if page.is_empty() {
        // 配置里没 endpoint 时走的是 `skipped_result`，到不了这儿；留兜底
        // 免得 `releaseUrl` 是空串让「打开发布页」按钮点了没反应。
        manifest::resolve_url("", &release.file.url)
    } else {
        page
    };

    let should_broadcast = {
        let state = shared(app);
        let mut inner = lock_arc(&state);
        inner.apply_available(release, notes.clone(), page.clone())
    };

    if should_broadcast {
        emit(
            app,
            "update:available",
            json!({
                "currentVersion": current_version,
                "newVersion": new_version,
                "releaseNotes": notes,
                "distribution": DISTRIBUTION_INSTALLER,
                "supportsAutoInstall": true,
                "releaseUrl": page,
                "silent": silent,
            }),
        );
    } else {
        crate::worker::log_line(
            "发现新版本，但下载/安装正在进行或已下载同一版本，保持当前更新状态",
        );
    }

    json!({
        "success": true,
        "available": true,
        "currentVersion": current_version,
        "latestVersion": new_version,
        "skipped": false,
        "distribution": DISTRIBUTION_INSTALLER,
        "supportsAutoInstall": true,
        "releaseUrl": page,
    })
}

fn no_update_result(current_version: &str, release_url: &str) -> JsonValue {
    json!({
        "success": true,
        "available": false,
        "currentVersion": current_version,
        "latestVersion": JsonValue::Null,
        "skipped": false,
        "distribution": DISTRIBUTION_INSTALLER,
        "supportsAutoInstall": true,
        "releaseUrl": release_url,
    })
}

pub(super) async fn check(app: &AppHandle, current_version: &str, release_url: &str) -> JsonValue {
    run(app, current_version, release_url, false).await
}

/// 后台巡检用的一次检查。
///
/// 与 [`check`] 的**唯一区别**是发现新版时 `silent: true`：只点亮顶栏图标，
/// 不弹窗抢焦点。其余行为（拉清单、比版本、写状态）完全一致 ——
/// 写状态不能少，否则用户点顶栏图标时看到的是旧快照。
///
/// 本仓独有：上游不发布、不检查更新，这条路径只为本仓服务。
pub(super) async fn patrol(app: &AppHandle, current_version: &str, release_url: &str) -> JsonValue {
    run(app, current_version, release_url, true).await
}

/// 一次检查失败。
///
/// 两条路的区别**只在要不要把界面推入 `error`**：
///
/// - `silent = false`（用户点了「检查更新」）：必须广播。用户正盯着按钮等结果，
///   不给反馈就是需求 #13 那个「点了没反应」的病。
/// - `silent = true`（后台巡检）：**绝不能广播**。渲染层 `App.tsx` L251-256
///   对 `error` 相位不查 `silent`，收到就 `toast.error` + 弹窗 —— 巡检每 6 小时
///   碰上一次网络抖动，就是每 6 小时抢一次用户的焦点。后台任务不该有存在感。
///
/// 巡检失败也**不往 `UpdaterState` 里写 `phase = "error"`**：那个 state 是用户点
/// 顶栏图标时看到的东西，写进去就变成一个凭空出现的红叉，而用户根本没发起这次检查。
/// 真要汇报失败，等用户下次自己点——那时 `silent = false`，话自然会说清。
/// 主动检查失败时把界面推进 error；下载/安装进行中则不动当前状态，返回 `true` 表示被挡下。
///
/// 独立出来是因为 `check-patrol-silent.mjs` 靠「`if silent` 到 `emit_error` 之间没有 phase = error」
/// 来钉住巡检静默；这个赋值留在 `fail()` 里会被那段切片误判成静默分支也写了。
fn mark_error(app: &AppHandle, message: &str) -> bool {
    let state = shared(app);
    let mut inner = lock_arc(&state);
    if inner.is_busy() {
        return true;
    }
    inner.phase = "error";
    inner.error = Some(message.to_string());
    false
}

fn fail(app: &AppHandle, message: String, silent: bool) -> JsonValue {
    if silent {
        crate::worker::log_line(&format!("巡检失败（不打扰用户）：{message}"));
        return failure_result(message);
    }

    if mark_error(app, &message) {
        // 用户正在下载/安装时，一次重查失败不该把界面推入 error 并弹窗。
        crate::worker::log_line(&format!(
            "检查更新失败（下载/安装进行中，不打断当前状态）：{message}"
        ));
        return failure_result(message);
    }

    emit_error(app, &message);
    failure_result(message)
}

/// `silent` = 是不是后台巡检发起的。
async fn run(app: &AppHandle, current_version: &str, release_url: &str, silent: bool) -> JsonValue {
    if is_dev_build() {
        return skipped_result(current_version, release_url);
    }

    // 没配 endpoint 不是「出错」，是「这个构建没有更新源」—— 当成跳过，
    // 否则用户会在 dev / 定制构建里看到一个红叉。
    let Some(endpoint) = configured_endpoint(app) else {
        return skipped_result(current_version, release_url);
    };

    let text = match fetch_text(&endpoint, "发布清单（latest.yml）").await {
        Ok(text) => text,
        Err(message) => return fail(app, message, silent),
    };

    let release = match manifest::parse(&text) {
        Ok(release) => release,
        Err(message) => {
            // 清单是发布侧产的，解析失败是**发版流程**的 bug，不是用户操作失误。
            // 所以文案要说清「清单有问题」，别让用户以为是自己网络坏了。
            return fail(app, format!("更新清单有问题：{message}"), silent);
        }
    };

    if !manifest::is_newer(&release.version, current_version) {
        {
            let state = shared(app);
            let mut inner = lock_arc(&state);
            // 正在下载/安装，或已经下好了包：这次「无更新」不能清掉当前相位。
            if !inner.is_busy() && inner.phase != "downloaded" {
                inner.phase = "idle";
                inner.available_version = None;
                inner.error = None;
            }
        }
        return no_update_result(current_version, release_url);
    }

    // 清单到手才拉说明：版本号已经确定，不必为一个可能用不上的请求先跑一趟。
    let notes = fetch_release_notes(&endpoint, &release).await;

    announce(
        app,
        current_version,
        release,
        notes,
        release_url.to_string(),
        silent,
    )
}
