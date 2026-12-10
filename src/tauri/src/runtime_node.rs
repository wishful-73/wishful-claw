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
use std::sync::atomic::Ordering;
use std::time::Instant;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;
use crate::http::build_client;
use crate::node_fetch;
use crate::runtime_job::{Snapshot, NODE, PROGRESS_INTERVAL};

/// 与 `node-runtime.ts` 的 `NODE_EXE_NAME` 同一口径。
#[cfg(windows)]
pub(crate) const NODE_EXE_NAME: &str = "node.exe";
#[cfg(not(windows))]
pub(crate) const NODE_EXE_NAME: &str = "node";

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
        "runtime-node:remove" => Some(remove(data_dir)),
        _ => None,
    }
}

// ─────────────────────────── 磁盘布局 ───────────────────────────

pub(crate) use crate::node_fetch::runtime_node_root;

use crate::node_fetch::read_record;

/// 现在能不能用 node（T-526 建，T-625 改判据）。
///
/// **判据只有一个**：`sidecar::resolve_node_with_source()` —— 也就是侧车真正会 spawn 的那一份。
/// 以前这里只看自己数据目录里的 `runtime/node/<记录>/node.exe`，于是「本机装着 node、
/// 侧车本来就能跑」的机器仍被市场弹窗拦下来要求再下一遍（T-625）。
///
/// 返回的 `exe` 是**实际会用**的那份（可能不在我们目录里），`managed` 才是「数据目录里也有
/// 我们自己那份」—— 设置页的「重新安装 / 卸载」按它显形，不能把别人装的当成自己能删的。
fn status(data_dir: &Path) -> JsonValue {
    let root = runtime_node_root(data_dir);
    let record = read_record(&root);
    let data_exe = record
        .as_ref()
        .map(|r| root.join(&r.version).join(NODE_EXE_NAME))
        // 「装了」的判据是**解释器在位**，不是记录在。记录在而 exe 被删掉
        // （用户手工清了目录、杀毒软件吞了文件）时要能重新装，不能被记录骗住。
        .filter(|path| path.is_file());

    let resolved = crate::sidecar::resolve_node_with_source();
    let source = resolved.as_ref().map(|(_, source)| source.key());
    let exe = resolved.map(|(path, _)| path);
    let installed = exe.is_some();

    // 数据目录里那份的版本就是目录名（下载时定的）；别处的只能试跑问一句。
    let version = match source {
        Some("data") => record.as_ref().map(|r| r.version.clone()),
        Some(_) => exe.as_deref().and_then(crate::sidecar::node_version_label),
        None => None,
    };

    json!({
        "installed": installed,
        "version": version.unwrap_or_default(),
        "exe": exe,
        "source": source,
        "managed": data_exe.is_some(),
        "root": root.to_string_lossy(),
        "job": NODE.job_json(),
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


// ─────────────────────────── 通道 ───────────────────────────

fn start(app: &tauri::AppHandle, data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let wanted = map_str(args, "version")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    // T-526 刀 7：「重新安装」用。不设它的话同版本直接早退，修不了「exe 被吞掉」的盘。
    let force = arg_bool(args, "force");

    if let Err(current) = NODE.begin(wanted.clone().unwrap_or_default()) {
        return Ok(json!({ "started": false, "reason": "busy", "job": current }));
    }

    let app = app.clone();
    let data_dir = data_dir.to_path_buf();
    NODE.set_stage(&app, "resolving", "", 0, 0, "");
    tauri::async_runtime::spawn(async move {
        run_job(app, data_dir, wanted, force).await;
    });

    Ok(json!({ "started": true, "job": NODE.job_json() }))
}

fn cancel() -> JsonValue {
    let running = NODE.request_cancel();
    json!({ "cancelling": running, "job": NODE.job_json() })
}

async fn run_job(app: tauri::AppHandle, data_dir: PathBuf, wanted: Option<String>, force: bool) {
    match install(&app, &data_dir, wanted, force).await {
        Ok((version, sha)) => {
            NODE.finish(
                &app,
                Snapshot {
                    version: version.clone(),
                    ..Snapshot::idle("done")
                },
            )
            .await;
            crate::worker::log_line(&format!(
                "node 运行时就绪：{version}（sha256 {}…）",
                &sha[..sha.len().min(12)]
            ));
        }
        Err(err) if err == node_fetch::CANCELLED => {
            NODE.finish(&app, Snapshot::stopped("cancelled", "已取消")).await;
            crate::worker::log_line("node 运行时下载已取消");
        }
        Err(err) => {
            NODE.finish(&app, Snapshot::stopped("error", err.clone())).await;
            crate::worker::log_line(&format!("node 运行时安装失败：{err}"));
        }
    }
}

// ─────────────────────────── 主流程 ───────────────────────────

/// 成功时返回 `(版本, zip 的 sha256)`。
async fn install(
    app: &tauri::AppHandle,
    data_dir: &Path,
    wanted: Option<String>,
    force: bool,
) -> Result<(String, String), String> {
    let root = runtime_node_root(data_dir);
    fs::create_dir_all(&root)
        .map_err(|err| format!("创建运行时目录失败（{}）：{err}", root.display()))?;

    // 0. 已经有可用运行时、且没点名要别的版本、也不是「重新安装」→ 直接交差。
    if !force {
        if let Some(record) = read_record(&root) {
            let exe = root.join(&record.version).join(NODE_EXE_NAME);
            let same = wanted.as_deref().map(|w| w == record.version).unwrap_or(true);
            if same && exe.is_file() {
                return Ok((record.version, String::new()));
            }
        }
    }

    let client = build_client()?;

    // 1. 版本：没点名就取最新 LTS。
    let version = match wanted {
        Some(v) => v,
        None => node_fetch::resolve_lts(&client).await?,
    };
    NODE.set_stage(app, "resolving", &version, 0, 0, "");

    let arch = node_fetch::platform_arch()?;
    let zip_name = format!("node-{version}-{arch}.zip");
    NODE.check_cancel()?;

    // 2. 哈希：先拿到官方清单，再下包 —— 顺序反了就只能「下完再决定信不信」。
    let expected = node_fetch::fetch_sha256(&client, &version, &zip_name).await?;
    NODE.check_cancel()?;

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
                NODE.set_stage(app, "downloading", &version, received, total, "");
            }
        },
        || NODE.cancel.load(Ordering::SeqCst),
    )
    .await?;
    verify_download(&expected, &actual, &part)?;

    // 4. 解压：先落到临时目录，成功后再整体换名。
    //    直接解到 `<version>/` 的话，中途失败会留下一个「看起来装好了」的目录。
    NODE.check_cancel()?;
    NODE.set_stage(app, "extracting", &version, 0, 0, "");
    let staging = root.join(format!(".staging-{version}"));
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    let zip_path = part.clone();
    let staging_for_task = staging.clone();
    tauri::async_runtime::spawn_blocking(move || node_fetch::extract(&zip_path, &staging_for_task))
        .await
        .map_err(|err| format!("解压任务异常：{err}"))??;
    NODE.check_cancel()?;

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
    // 落位交给 `place_dir`：它会退避重试并在必要时逐项移动，
    // 失败时自己清掉半截目录。这里只负责把「是哪个运行时」包在错误里。
    crate::dist_fetch::place_dir(&staging, &target)
        .map_err(|err| format!("运行时目录落位失败（{}）：{err}", target.display()))?;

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
    node_fetch::write_record(&root, &record)?;

    let _ = fs::remove_file(&part);
    let _ = fs::remove_dir(&download_dir);

    Ok((version, actual))
}


/// 卸载运行时（T-526 刀 7）。
///
/// 只动数据目录下的 `runtime/node`：不碰系统 node，不碰已装插件。
/// **删之前必须先停 sidecar** —— 那是调用方（`dispatch::runtime-node:remove`）的责任，
/// 这里只管「确实没任务在跑」这一条，免得把别人正在写的目录拆掉。
pub(crate) fn remove(data_dir: &Path) -> Result<JsonValue, String> {
    let running = NODE
        .job
        .lock()
        .map(|guard| guard.as_ref().map(|s| s.running).unwrap_or(false))
        .unwrap_or(false);
    if running {
        return Err("运行时正在安装，等它结束或取消后再卸载".to_string());
    }
    let root = runtime_node_root(data_dir);
    if root.exists() {
        fs::remove_dir_all(&root).map_err(|err| {
            format!(
                "删不掉运行时目录（{}）：{err}。多半是它正被使用，重启应用后再试。",
                root.display()
            )
        })?;
    }
    // 任务槽里上一次的结果（done / error）跟着清掉，否则界面会“卸了还报旧版本”。
    NODE.clear();
    Ok(status(data_dir))
}

/// 下载完成后的完整性判据（T-526 验收判据 6）。
///
/// 抽成独立函数只为**可测**：它守着「校验不过就把 `.part` 删掉、把两个摘要都写在话里」
/// 这条线，而 `install()` 里其余步骤要 `AppHandle` 与真网络，量不了。
///
/// 顺序是刻意的：**先删档再返回错**。留着半截包下次会被当成「已下载」续传，
/// 于是同一个坏包永远校验不过又永远不重下。
fn verify_download(expected: &str, actual: &str, part: &Path) -> Result<(), String> {
    if actual == expected {
        return Ok(());
    }
    let _ = fs::remove_file(part);
    Err(format!(
        "校验失败：官方清单写 {expected}，实际下载到 {actual}。文件已删除，可重试。"
    ))
}

/// 从 messagepack 参数里读一个布尔。非布尔（含字符串 `"true"`）一律当假 ——
/// 渲染层来的值当不可信，跟 `file_search` 里 `reveal` 同一口径。
fn arg_bool(args: &MpValue, key: &str) -> bool {
    let MpValue::Map(entries) = args else {
        return false;
    };
    entries
        .iter()
        .any(|(k, v)| k.as_str() == Some(key) && v.as_bool().unwrap_or(false))
}

// ─────────────────────────── 小工具 ───────────────────────────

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

    fn scratch_part(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wc-runtime-node-{name}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let part = dir.join("node-v24.15.0-win-x64.zip.part");
        fs::write(&part, b"tampered").unwrap();
        part
    }

    #[test]
    fn verify_download_accepts_matching_sha_and_keeps_part() {
        let part = scratch_part("ok");
        let sha = "a".repeat(64);
        assert!(verify_download(&sha, &sha, &part).is_ok());
        assert!(part.is_file(), "校验通过时包要留着给解压用");
        let _ = fs::remove_dir_all(part.parent().unwrap());
    }

    #[test]
    fn verify_download_rejects_tampered_and_deletes_part() {
        // 判据 6：篡改包拒绝落地。话里必须两个摘要都在 —— 否则用户只能看到
        // 「校验失败」这四个字，排查时连该不该重下都判断不了。
        let part = scratch_part("bad");
        let expected = "a".repeat(64);
        let actual = "b".repeat(64);
        let err = verify_download(&expected, &actual, &part).unwrap_err();
        assert!(err.contains(&expected) && err.contains(&actual), "两个摘要都要在：{err}");
        assert!(err.contains("文件已删除，可重试"), "要告诉用户下一步：{err}");
        assert!(!part.exists(), "校验不过的 .part 必须删掉，否则下次会被当已下载续传");
        let _ = fs::remove_dir_all(part.parent().unwrap());
    }
}
