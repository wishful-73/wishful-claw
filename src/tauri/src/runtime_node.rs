//! 数据目录里的 Node 运行时：按需下载 / 校验 / 解压（T-526 刀 3）。
//!
//! ## 为什么在壳里做，而不是交给 worker
//!
//! 这一步发生在**运行时还不存在**的时候 —— worker 自己就是 node 进程，让它去
//! 下载自己的解释器是个鸡生蛋。所以下载器只能是天生就在的原生层：壳。
//!
//! ## 落盘口径
//!
//! 与 `src/host/lib/node-runtime.ts` 是同一份契约，改动必须两边同时改：
//!
//! ```text
//! <数据目录>/runtime/node/
//!   current.json                 { version, source, installedAt, sha256 }
//!   <version>/node.exe
//!   <version>/node_modules/npm/bin/npm-cli.js
//! ```
//!
//! 版本号形如 `v24.15.0`，**目录名即版本**；`current.json` 里没有记录时 host 侧
//! 一律返回 null（不猜版本），所以写记录必须是「解压成功且 node.exe 在位」之后
//! 的最后一步 —— 提前写会留下一个指向半截目录的记录。
//!
//! ## 完整性
//!
//! 官方 `SHASUMS256.txt` 逐版本发布，先取它、再下 zip、边下边算 sha256，
//! 下完比对。不校验就等于「往用户机器上跑一个中间人可以替换的解释器」。
//!
//! ## 取消
//!
//! 取消走一个进程级 `AtomicBool`，下载循环每块检查一次（单块最大 8 KB，响应即时），
//! 取消时删掉 `.part`，不留半截文件骗下一次「已下载」。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;
use crate::events::emit_to_renderer;
use crate::http::build_client;
use crate::node_fetch;

/// 进度事件名。渲染层订阅 `runtime-node:progress`（见 `events.rs` 的命名规则，
/// 这条不在 `MESSAGEPACK_EVENTS` 里，走裸 JSON）。
const PROGRESS_EVENT: &str = "runtime-node:progress";

/// 进度事件最小间隔。按块发会一秒上百条，渲染层光重渲染就把主线程压住。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// 与 `node-runtime.ts` 的 `NODE_EXE_NAME` 同一口径。
#[cfg(windows)]
pub(crate) const NODE_EXE_NAME: &str = "node.exe";
#[cfg(not(windows))]
pub(crate) const NODE_EXE_NAME: &str = "node";

/// 一次安装任务的快照。`running` 单独一位是因为「最近一次结果」要留着给
/// 设置页/市场显示，而「能不能再点一次」只看它。
#[derive(Clone)]
struct Snapshot {
    running: bool,
    stage: &'static str,
    version: String,
    received: u64,
    total: u64,
    message: String,
}

impl Snapshot {
    fn to_json(&self) -> JsonValue {
        json!({
            "running": self.running,
            "stage": self.stage,
            "version": self.version,
            "received": self.received,
            "total": self.total,
            "message": self.message,
        })
    }
}

/// 进程级任务槽。**同时只允许一个**：两个任务写同一个 `<version>/` 目录会互相拆台。
static JOB: Mutex<Option<Snapshot>> = Mutex::new(None);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// 返回 `None` 表示不归本模块管。
///
/// 三条通道都在壳里实现：worker 侧没有对应方法，落到兜底会被猜成
/// `runtime-node/status` 这种带斜杠的方法名，必然失败且污染「未接通道」诊断。
pub async fn handle(
    app: &tauri::AppHandle,
    data_dir: &Path,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "runtime-node:status" => Some(Ok(status(data_dir))),
        "runtime-node:check" => Some(check(data_dir).await),
        "runtime-node:ensure" => Some(start(app, data_dir, args)),
        "runtime-node:cancel" => Some(Ok(cancel())),
        _ => None,
    }
}

// ─────────────────────────── 磁盘布局 ───────────────────────────

pub(crate) use crate::node_fetch::runtime_node_root;

use crate::node_fetch::read_record;

fn status(data_dir: &Path) -> JsonValue {
    let root = runtime_node_root(data_dir);
    let record = read_record(&root);
    let version = record.as_ref().map(|r| r.version.clone()).unwrap_or_default();
    let exe = record
        .as_ref()
        .map(|r| root.join(&r.version).join(NODE_EXE_NAME));
    // 「装了」的判据是**解释器在位**，不是记录在。记录在而 exe 被删掉
    // （用户手工清了目录、杀毒软件吞了文件）时，要能重新装，不能被记录骗住。
    let installed = exe.as_ref().map(|p| p.is_file()).unwrap_or(false);

    json!({
        "installed": installed,
        "version": if installed { version } else { String::new() },
        "exe": exe.filter(|_| installed).map(|p| p.to_string_lossy().into_owned()),
        "root": root.to_string_lossy(),
        "job": job_json(),
    })
}

/// 查「有没有新版 LTS」（T-526 刀 5）。
///
/// 读不到版本表时**不报错**，把原因放在 `error` 里返回：设置页要能区分
/// 「当前已是最新」和「没联网所以不知道」，不能把后者说成前者。
async fn check(data_dir: &Path) -> Result<JsonValue, String> {
    let root = runtime_node_root(data_dir);
    let installed = read_record(&root)
        .map(|r| root.join(&r.version).join(NODE_EXE_NAME).is_file().then_some(r.version))
        .flatten();

    let client = match build_client() {
        Ok(client) => client,
        Err(err) => {
            return Ok(json!({
                "installedVersion": installed,
                "latestVersion": JsonValue::Null,
                "hasUpdate": false,
                "error": err,
            }))
        }
    };

    match node_fetch::resolve_lts(&client).await {
        Ok(latest) => {
            let has_update = installed.as_deref().map(|v| v != latest).unwrap_or(false);
            Ok(json!({
                "installedVersion": installed,
                "latestVersion": latest,
                "hasUpdate": has_update,
                "error": JsonValue::Null,
            }))
        }
        Err(err) => Ok(json!({
            "installedVersion": installed,
            "latestVersion": JsonValue::Null,
            "hasUpdate": false,
            "error": err,
        })),
    }
}

fn job_json() -> JsonValue {
    match JOB.lock() {
        Ok(guard) => guard
            .as_ref()
            .map(|snapshot| snapshot.to_json())
            .unwrap_or(JsonValue::Null),
        Err(_) => JsonValue::Null,
    }
}

// ─────────────────────────── 通道 ───────────────────────────

fn start(app: &tauri::AppHandle, data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let wanted = map_str(args, "version")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    {
        let mut guard = JOB
            .lock()
            .map_err(|_| "运行时任务状态被占用，换一次再试".to_string())?;
        if guard.as_ref().map(|s| s.running).unwrap_or(false) {
            let current = guard.as_ref().map(|s| s.to_json()).unwrap_or(JsonValue::Null);
            return Ok(json!({ "started": false, "reason": "busy", "job": current }));
        }
        CANCEL.store(false, Ordering::SeqCst);
        *guard = Some(Snapshot {
            running: true,
            stage: "resolving",
            version: wanted.clone().unwrap_or_default(),
            received: 0,
            total: 0,
            message: String::new(),
        });
    }

    let app = app.clone();
    let data_dir = data_dir.to_path_buf();
    emit(&app, "resolving", "", 0, 0, "");
    tauri::async_runtime::spawn(async move {
        run_job(app, data_dir, wanted).await;
    });

    Ok(json!({ "started": true, "job": job_json() }))
}

fn cancel() -> JsonValue {
    let running = JOB
        .lock()
        .map(|g| g.as_ref().map(|s| s.running).unwrap_or(false))
        .unwrap_or(false);
    if running {
        CANCEL.store(true, Ordering::SeqCst);
    }
    json!({ "cancelling": running, "job": job_json() })
}

async fn run_job(app: tauri::AppHandle, data_dir: PathBuf, wanted: Option<String>) {
    match install(&app, &data_dir, wanted).await {
        Ok((version, sha)) => {
            finish(
                &app,
                Snapshot {
                    running: false,
                    stage: "done",
                    version: version.clone(),
                    received: 0,
                    total: 0,
                    message: String::new(),
                },
            )
            .await;
            crate::worker::log_line(&format!(
                "node 运行时就绪：{version}（sha256 {}…）",
                &sha[..sha.len().min(12)]
            ));
        }
        Err(err) if err == node_fetch::CANCELLED => {
            finish(
                &app,
                Snapshot {
                    running: false,
                    stage: "cancelled",
                    version: String::new(),
                    received: 0,
                    total: 0,
                    message: "已取消".to_string(),
                },
            )
            .await;
            crate::worker::log_line("node 运行时下载已取消");
        }
        Err(err) => {
            finish(
                &app,
                Snapshot {
                    running: false,
                    stage: "error",
                    version: String::new(),
                    received: 0,
                    total: 0,
                    message: err.clone(),
                },
            )
            .await;
            crate::worker::log_line(&format!("node 运行时安装失败：{err}"));
        }
    }
}

async fn finish(app: &tauri::AppHandle, snapshot: Snapshot) {
    let stage = snapshot.stage;
    let version = snapshot.version.clone();
    let message = snapshot.message.clone();
    let payload = snapshot.to_json();
    if let Ok(mut guard) = JOB.lock() {
        *guard = Some(snapshot);
    }
    emit(app, stage, &version, 0, 0, &message);
    // 终止态再单独发一条事件：渲染层等的是「结束了」，进度事件可能被节流吞掉最后一条。
    emit_to_renderer(app, "runtime-node:state", payload);
}

// ─────────────────────────── 主流程 ───────────────────────────

/// 成功时返回 `(版本, zip 的 sha256)`。
async fn install(
    app: &tauri::AppHandle,
    data_dir: &Path,
    wanted: Option<String>,
) -> Result<(String, String), String> {
    let root = runtime_node_root(data_dir);
    fs::create_dir_all(&root)
        .map_err(|err| format!("创建运行时目录失败（{}）：{err}", root.display()))?;

    // 0. 已经有可用运行时、且没点名要别的版本 → 直接交差。
    if let Some(record) = read_record(&root) {
        let exe = root.join(&record.version).join(NODE_EXE_NAME);
        let same = wanted.as_deref().map(|w| w == record.version).unwrap_or(true);
        if same && exe.is_file() {
            return Ok((record.version, String::new()));
        }
    }

    let client = build_client()?;

    // 1. 版本：没点名就取最新 LTS。
    let version = match wanted {
        Some(v) => v,
        None => node_fetch::resolve_lts(&client).await?,
    };
    set_stage(app, "resolving", &version, 0, 0, "");

    let arch = node_fetch::platform_arch()?;
    let zip_name = format!("node-{version}-{arch}.zip");
    check_cancel()?;

    // 2. 哈希：先拿到官方清单，再下包 —— 顺序反了就只能「下完再决定信不信」。
    let expected = node_fetch::fetch_sha256(&client, &version, &zip_name).await?;
    check_cancel()?;

    // 3. 下载（边下边算，落 pun .part）。
    let download_dir = root.join(".download");
    fs::create_dir_all(&download_dir)
        .map_err(|err| format!("创建下载目录失败（{}）：{err}", download_dir.display()))?;
    let part = download_dir.join(format!("{zip_name}.part"));
    // 进度节流放在这里而不是下载器内部：下载器只管「搬字节」，
    // 多久刷一次界面是编排层的事（PROGRESS_INTERVAL）。
    let mut last_emit = Instant::now() - PROGRESS_INTERVAL;
    let actual = node_fetch::download(
        &client,
        &version,
        &zip_name,
        &part,
        |received, total| {
            if received == 0 || last_emit.elapsed() >= PROGRESS_INTERVAL {
                last_emit = Instant::now();
                set_stage(app, "downloading", &version, received, total, "");
            }
        },
        || CANCEL.load(Ordering::SeqCst),
    )
    .await?;
    if actual != expected {
        let _ = fs::remove_file(&part);
        return Err(format!(
            "校验失败：官方清单写 {expected}，实际下载到 {actual}。文件已删除，可重试。"
        ));
    }

    // 4. 解压：先落到临时目录，成功后再整体换名。
    //    直接解到 `<version>/` 的话，中途失败会留下一个「看起来装好了」的目录。
    check_cancel()?;
    set_stage(app, "extracting", &version, 0, 0, "");
    let staging = root.join(format!(".staging-{version}"));
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    let zip_path = part.clone();
    let staging_for_task = staging.clone();
    tauri::async_runtime::spawn_blocking(move || node_fetch::extract(&zip_path, &staging_for_task))
        .await
        .map_err(|err| format!("解压任务异常：{err}"))??;
    check_cancel()?;

    let target = root.join(&version);
    if target.exists() {
        // 覆盖安装（换版本）时旧目录要先清掉。目录正被运行中的 node 占着时这里会失败，
        // 错误要能读懂 —— 那是「先用着旧版本」的意思，不是「装坏了」。
        fs::remove_dir_all(&target).map_err(|err| {
            format!(
                "旧运行时目录删不掉（{}）：{err}。多半是它正在被使用，重启应用后再试。",
                target.display()
            )
        })?;
    }
    fs::rename(&staging, &target).map_err(|err| {
        let _ = fs::remove_dir_all(&staging);
        format!("运行时目录落位失败（{}）：{err}", target.display())
    })?;

    // 5. 落位校验 + 写记录。**顺序不能反**：记录先写等于把半截目录当成可用运行时。
    let exe = target.join(NODE_EXE_NAME);
    if !exe.is_file() {
        return Err(format!(
            "解压后没找到 {} —— 包结构与预期不符，已中止。",
            exe.display()
        ));
    }
    let record = json!({
        "version": version,
        "source": "nodejs.org",
        "installedAt": chrono::Utc::now().to_rfc3339(),
        "sha256": actual,
    });
    fs::write(
        node_fetch::record_path(&root),
        serde_json::to_string_pretty(&record).unwrap_or_else(|_| record.to_string()),
    )
    .map_err(|err| format!("写版本记录失败：{err}"))?;

    let _ = fs::remove_file(&part);
    let _ = fs::remove_dir(&download_dir);

    Ok((version, actual))
}


// ─────────────────────────── 小工具 ───────────────────────────

fn check_cancel() -> Result<(), String> {
    if CANCEL.load(Ordering::SeqCst) {
        Err(node_fetch::CANCELLED.to_string())
    } else {
        Ok(())
    }
}

fn set_stage(
    app: &tauri::AppHandle,
    stage: &'static str,
    version: &str,
    received: u64,
    total: u64,
    message: &str,
) {
    if let Ok(mut guard) = JOB.lock() {
        if let Some(snapshot) = guard.as_mut() {
            snapshot.stage = stage;
            snapshot.version = version.to_string();
            snapshot.received = received;
            snapshot.total = total;
            snapshot.message = message.to_string();
        }
    }
    emit(app, stage, version, received, total, message);
}

fn emit(
    app: &tauri::AppHandle,
    stage: &str,
    version: &str,
    received: u64,
    total: u64,
    message: &str,
) {
    emit_to_renderer(
        app,
        PROGRESS_EVENT,
        json!({
            "stage": stage,
            "version": version,
            "received": received,
            "total": total,
            "message": message,
        }),
    );
}

#[cfg(test)]
mod tests {
    // 排一下：本文件现在只剩下「状态快照 / 通道」两件事，单测也就这一条 ——
    // 路径契约的测已经跟着 `runtime_node_root` 搬到 `node_fetch.rs` 了。
    #[allow(unused_imports)]
    use super::*;

    #[test]
    fn runtime_root_matches_host_contract() {
        let root = runtime_node_root(Path::new("C:\\data"));
        assert!(root.ends_with("runtime\\node") || root.ends_with("runtime/node"));
    }
}
