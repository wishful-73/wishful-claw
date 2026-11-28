//! 下载与安装两段生命周期。两者都必须脱离调用栈：下载是异步任务，
//! 安装是 blocking 任务（Windows 上装完会 terminate 当前进程）。
//!
//! ## 为什么自己写下载
//!
//! 原来 `Update::download` 一次吐一整块 `Vec<u8>` 给我们，代价是 70~130 MB 全在内存里，
//! 而且进度只能靠它的 `on_chunk` 回调。自己写之后拿到两样东西：
//!
//! | 能力 | 靠什么 |
//! |---|---|
//! | 边下边校验 | `sha2` 摘要器跟写盘同步喂，下完立刻能判 |
//! | 断点/重试的余地 | 包已经落成文件，不是内存里的半截 |
//!
//! ## 为什么自己写安装
//!
//! 本仓的安装器是**自己画的**（`src/tauri/nsis/installer.nsi`），参数语义由模板定：
//! `/S` 静默、`/UPDATE` 跳过 WebView2 与快捷方式重建、`/R` 装完启动应用。
//! 插件传的参数集是它自己的取舍，改模板的人不会去看插件源码 —— 自己传，
//! 参数和模板就在同一份代码里对得上。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value as JsonValue};
use sha2::{Digest, Sha512};
use tauri::AppHandle;

use super::check::{emit, emit_error, failure_result};
use super::manifest;
use super::state::{lock_arc, shared};

/// 安装器参数。与 `installer.nsi` 的 `$UpdateMode` / `${Silent}` / `/R` 三条分支一一对应。
///
/// - `/S`：NSIS 内建静默标志，`${Silent}` 为真
/// - `/UPDATE`：模板 392 行解析，跳过 WebView2 下载与快捷方式重建
/// - `/R`：模板 729 行，装完用 `RunAsUser` 重新拉起本程序
const INSTALLER_ARGS: [&str; 3] = ["/S", "/UPDATE", "/R"];

/// 安装包落盘的临时文件名前缀。用固定前缀是为了**下次下载能顺手清掉上一次的**。
const TEMP_PREFIX: &str = "wishful-claw-update-";

/// 下载目标路径。放在系统 temp 下：装完进程就退了，不需要替用户管生命周期，
/// 也不该往用户的下载目录里丢一个 130 MB 的 exe。
fn download_target(version: &str) -> PathBuf {
    let safe: String = version
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    std::env::temp_dir().join(format!("{TEMP_PREFIX}{safe}.exe"))
}

/// 清掉本前缀的历史安装包。
///
/// 只在开始下载时调用：那时不会有别的下载在写同一个前缀（`begin_download` 已经
/// 挡过重入），而装完之后新版本启动时不必再操心清理。
fn purge_stale_installers(keep: &Path) {
    let dir = std::env::temp_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(TEMP_PREFIX) || !name.ends_with(".exe") {
            continue;
        }
        let path = entry.path();
        if path == keep {
            continue;
        }
        // 删不掉就算了（可能正被安装器占着），清理是附加价值，不该拦住下载。
        let _ = std::fs::remove_file(&path);
    }
}

fn sha512_base64(digest: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(digest)
}

pub(super) fn start_download(app: &AppHandle) -> JsonValue {
    let state = shared(app);

    let (release, target) = {
        let inner = lock_arc(&state);
        if inner.downloading {
            // 已经在下了，把同一个 operation id 还回去 —— 渲染层据此继续收进度事件。
            return json!({ "success": true, "operationId": inner.operation_id });
        }
        match inner.pending_release.clone() {
            Some(release) => {
                let target = download_target(&release.version);
                (release, target)
            }
            None => return failure_result("还没有可下载的更新，请先检查更新"),
        }
    };

    let operation_id = {
        let mut inner = lock_arc(&state);
        inner.begin_download()
    };

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = shared(&app_handle);
        let version = release.version.clone();
        purge_stale_installers(&target);

        match transfer(&app_handle, &state, &release, &target).await {
            Ok(()) => {
                let payload = {
                    let mut guard = lock_arc(&state);
                    guard.phase = "downloaded";
                    guard.downloading = false;
                    guard.percent = Some(100.0);
                    guard.downloaded_version = Some(version.clone());
                    guard.installer_path = Some(target.clone());
                    let mut payload = guard.progress_json();
                    payload["version"] = json!(version);
                    payload
                };
                emit(&app_handle, "update:downloaded", payload);
            }
            Err(message) => {
                // 校验失败或传输中断：把半截文件删掉，别让它冒充「已下载」。
                let _ = std::fs::remove_file(&target);
                {
                    let mut guard = lock_arc(&state);
                    guard.phase = "error";
                    guard.downloading = false;
                    guard.error = Some(message.clone());
                    guard.percent = None;
                }
                emit_error(&app_handle, &message);
            }
        }
    });

    json!({ "success": true, "operationId": operation_id })
}

/// 下载入口：优先差分，任何一步不成立就退回全量。
///
/// **「差分失败」和「下载失败」是两件事**：前者静默退全量（用户只是多等一会儿），
/// 后者才该报错。两者的边界就划在 [`diff_transfer`] 的返回值上。
async fn transfer(
    app: &AppHandle,
    state: &std::sync::Arc<std::sync::Mutex<super::state::Inner>>,
    release: &manifest::ReleaseManifest,
    target: &Path,
) -> Result<(), String> {
    if let Some(old_package) = super::diff::installed_package(app) {
        match super::diff::diff_transfer(app, state, release, target, &old_package).await {
            Ok(()) => return Ok(()),
            Err(reason) => {
                // 差分会留下半截文件，退回全量前必须清掉：全量那条路是新开文件，
                // 留着只会让后面的「大小不符」看起来像传输问题。
                let _ = std::fs::remove_file(target);
                {
                    let mut guard = lock_arc(state);
                    guard.transferred = None;
                    guard.percent = None;
                    guard.total = None;
                    guard.bytes_per_second = None;
                    guard.elapsed_ms = None;
                }
                // 降级对用户是静默的，但必须留一行痕迹 —— 否则「更新能用但不省流量」
                // 这种状态永远不会有人发现，直到某一版升级把所有人都拖成全量。
                crate::log::log_from(
                    "updater",
                    &format!("差分更新不可用，退回全量下载：{reason}"),
                );
            }
        }
    }

    full_transfer(app, state, release, target).await
}

/// 全量下载：边下边写盘边摘要。
async fn full_transfer(
    app: &AppHandle,
    state: &std::sync::Arc<std::sync::Mutex<super::state::Inner>>,
    release: &manifest::ReleaseManifest,
    target: &Path,
) -> Result<(), String> {
    let endpoint = super::check::configured_endpoint(app).unwrap_or_default();
    let url = manifest::resolve_url(&endpoint, &release.file.url);

    let client = crate::http::build_client()?;
    let response = client
        .get(&url)
        .header(reqwest::header::USER_AGENT, super::USER_AGENT)
        .send()
        .await
        .map_err(|err| format!("下载更新失败：{err}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("下载更新失败：服务器返回 HTTP {status}"));
    }
    let content_length = response.content_length();

    // 清单里有大小就拿来当 `total`：服务器不给 `Content-Length`（走 chunked 的
    // CDN 很常见）时，没这个数进度条只能一直转，用户以为卡死了。
    {
        let mut guard = lock_arc(state);
        if guard.total.is_none() && release.file.size > 0 {
            guard.total = Some(release.file.size);
            guard.declared_installer_size = Some(release.file.size);
        }
    }

    let mut file = std::fs::File::create(target).map_err(|err| format!("创建临时文件失败：{err}"))?;
    let mut hasher = Sha512::new();
    let mut response = response;

    // `Response::chunk()` 而不是 `bytes_stream().next()`：后者要多引一个
    // `futures-util`，而这里要的只是「一段一段拿」，`chunk()` 就是干这个的。
    loop {
        let chunk = response
            .chunk()
            .await
            .map_err(|err| format!("下载中断：{err}"))?;
        let Some(chunk) = chunk else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        file.write_all(&chunk)
            .map_err(|err| format!("写临时文件失败：{err}"))?;
        hasher.update(&chunk);

        // 进度事件仍按 120ms 节流、percent 单调 —— 渲染层信任这份节流（见 `state`）。
        emit_progress(app, state, chunk.len(), content_length);
    }

    file.flush()
        .map_err(|err| format!("写临时文件失败：{err}"))?;
    drop(file);

    verify_installer(target, release, hasher)
}

/// 进度事件。120ms 节流与 percent 单调在 `state::on_chunk` 里。
pub(super) fn emit_progress(
    app: &AppHandle,
    state: &std::sync::Arc<std::sync::Mutex<super::state::Inner>>,
    len: usize,
    content_length: Option<u64>,
) {
    let payload = {
        let mut guard = lock_arc(state);
        guard.on_chunk(len, content_length)
    };
    if let Some(payload) = payload {
        emit(app, "update:download-progress", payload);
    }
}

/// 落盘后统一校验：大小先报（比「sha512 不符」更能说明是截断而不是内容有鬼），
/// 再比摘要。全量与差分共用这一段，避免两条路各写一份、只修其中一条。
pub(super) fn verify_installer(
    target: &Path,
    release: &manifest::ReleaseManifest,
    hasher: Sha512,
) -> Result<(), String> {
    if release.file.size > 0 {
        let actual = std::fs::metadata(target).map(|m| m.len()).unwrap_or(0);
        if actual != release.file.size {
            return Err(format!(
                "安装包大小不符：清单写 {} 字节，实际下了 {actual} 字节",
                release.file.size
            ));
        }
    }

    let expected = release.file.sha512.trim();
    let actual = sha512_base64(&hasher.finalize());
    if !expected.eq_ignore_ascii_case(&actual) {
        // 摘要不一致只有两种可能：下载被中间人换了，或者发布侧清单与包不是同一次产出。
        // 两种都不该装 —— 把两个值都写进错误里，排查时不用去猜。
        return Err(format!(
            "安装包校验失败（sha512 不符），已丢弃：\n  清单 {expected}\n  实际 {actual}"
        ));
    }

    Ok(())
}

pub(super) fn start_install(app: &AppHandle) -> JsonValue {
    let state = shared(app);

    let installer: Option<PathBuf> = {
        let mut inner = lock_arc(&state);
        match inner.installer_path.clone() {
            Some(path) if path.is_file() => {
                inner.phase = "installing";
                inner.error = None;
                inner.expected_version = inner.available_version.clone();
                Some(path)
            }
            _ => None,
        }
    };

    let Some(installer) = installer else {
        return failure_result("安装包还没下载完，请先下载更新");
    };

    // 启动安装器会占住当前线程一直到进程消失，所以必须扔进 blocking 线程。
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match Command::new(&installer).args(INSTALLER_ARGS).spawn() {
            Ok(_child) => {
                // 安装器要覆盖 `wishful-claw.exe`，而那个文件正被我们自己占着。
                // 先给它 800ms 起来（它会在 `CheckIfAppIsRunning` 里等我们退出），
                // 再主动退 —— 不退的话安装器会等满超时然后弹「应用正在运行」。
                std::thread::sleep(std::time::Duration::from_millis(800));
                app_handle.exit(0);
            }
            Err(error) => {
                let message = format!("启动安装器失败：{error}");
                {
                    let state = shared(&app_handle);
                    let mut guard = lock_arc(&state);
                    guard.phase = "error";
                    guard.error = Some(message.clone());
                }
                emit_error(&app_handle, &message);
            }
        }
    });

    json!({ "success": true })
}
