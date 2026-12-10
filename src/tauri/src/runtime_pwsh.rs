//! 数据目录里的 PowerShell 7 运行时：按需下载 / 校验 / 解压（T-527 刀 3）。
//!
//! ## 为什么在壳里做
//!
//! 与 T-526 的 Node 运行时同理：这一步发生在「运行时还不存在」的时候，下载器只能是
//! 天生就在的原生层。顺带复用了那边的全部血泪（边下边算、剥包装目录、先暂存再换名）。
//!
//! ## 落盘口径
//!
//! ```text
//! <数据目录>/runtime/pwsh/
//!   current.json                 { version, source, installedAt, sha256 }
//!   <version>/pwsh.exe
//! ```
//!
//! 版本号形如 `7.7.0`（**不带 `v`**，目录名即版本）；`current.json` 里没有记录时
//! 一律当作「没装」，所以写记录必须是「解压成功且 pwsh.exe 在位」之后的最后一步。
//!
//! ## 与 Node 那份的唯一差别
//!
//! 官方 PowerShell zip 是**平铺**的（`pwsh.exe` 就在根），Node 的 zip 外面套了一层
//! `node-vX/` 目录。这个差异已经收进 `dist_fetch::extract` 的包装目录检测里，
//! 本文件不需要为此分叉。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Instant;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;
use crate::dist_fetch;
use crate::http::build_client;
use crate::pwsh_fetch::{self, Release, PWSH_EXE_NAME};
use crate::runtime_job::{Snapshot, PROGRESS_INTERVAL, PWSH};

/// 返回 `None` 表示不归本模块管。
///
/// 必须是显式匹配：worker 侧没有这些方法，落到兜底会被猜成
/// `runtime-pwsh/status` 这种带斜杠的方法名，必然失败且污染「未接通道」诊断。
pub async fn handle(
    app: &tauri::AppHandle,
    data_dir: &Path,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "runtime-pwsh:status" => Some(Ok(status(data_dir))),
        "runtime-pwsh:check" => Some(check(data_dir).await),
        "runtime-pwsh:ensure" => Some(start(app, data_dir, args)),
        "runtime-pwsh:cancel" => Some(Ok(cancel())),
        "runtime-pwsh:remove" => Some(remove(data_dir)),
        _ => None,
    }
}

// ─────────────────────────── 查询 ───────────────────────────

/// 现在能不能用 pwsh（T-527 建，T-625 改判据）。
///
/// 三级，与 node 侧同一套口径：
///   ① 数据目录 `runtime/pwsh/<记录>` 在位 → `source: data`（我们自己下的那份）
///   ② 设置里选中的那份能用 → `source: settings`（可能是自定义目录）
///   ③ 系统固定位置装的 7.x → `source: system`
///
/// 以前只看自己数据目录，于是「本机早装着 7.7、终端也在用」的机器仍被要求下载一遍
/// （T-625 §五 判据 5）。
fn status(data_dir: &Path) -> JsonValue {
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    let record = dist_fetch::read_record(&root);
    let data_exe = record
        .as_ref()
        .map(|r| root.join(&r.version).join(PWSH_EXE_NAME))
        // 「装了」的判据是**解释器在位**，不是记录在。记录在而 exe 被删掉
        // （用户手工清了目录、杀毒软件吞了文件）时要能重新装，不能被记录骗住。
        .filter(|path| path.is_file());

    let (exe, source, version) = if let Some(path) = data_exe.clone() {
        (
            Some(path.to_string_lossy().into_owned()),
            "data",
            record.as_ref().map(|r| r.version.clone()),
        )
    } else if let Some((path, version)) = crate::pwsh_shell::detect_configured_pwsh(data_dir) {
        (Some(path), "settings", Some(version))
    } else if let Some((path, version)) = crate::pwsh_shell::detect_system_pwsh() {
        (Some(path), "system", Some(version))
    } else {
        (None, "", None)
    };
    let installed = exe.is_some();

    json!({
        "installed": installed,
        "version": version.unwrap_or_default(),
        "exe": exe,
        "source": source,
        // 「数据目录里也有」→ 设置页才该显示「重新安装 / 卸载」（不能删别人装的那份）。
        "managed": data_exe.is_some(),
        "root": root.to_string_lossy(),
        "job": PWSH.job_json(),
    })
}

/// 查「有没有新版」。
///
/// 读不到版本表时**不报错**，把原因放在 `error` 里返回：设置页要能区分
/// 「当前已是最新」和「没联网所以不知道」，不能把后者说成前者。
async fn check(data_dir: &Path) -> Result<JsonValue, String> {
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    let installed = dist_fetch::read_record(&root).and_then(|r| {
        root.join(&r.version)
            .join(PWSH_EXE_NAME)
            .is_file()
            .then_some(r.version)
    });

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

    match pwsh_fetch::resolve_latest(&client, &mut pwsh_fetch::SourceGate::new()).await {
        Ok(release) => {
            let has_update = installed
                .as_deref()
                .map(|v| v != release.version)
                .unwrap_or(false);
            Ok(json!({
                "installedVersion": installed,
                "latestVersion": release.version,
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
    // 「重新安装」用。不设它的话同版本直接早退，修不了「exe 被吞掉」的盘。
    let force = arg_bool(args, "force");

    if let Err(current) = PWSH.begin(wanted.clone().unwrap_or_default()) {
        return Ok(json!({ "started": false, "reason": "busy", "job": current }));
    }

    let app = app.clone();
    let data_dir = data_dir.to_path_buf();
    PWSH.set_stage(&app, "resolving", "", 0, 0, "");
    tauri::async_runtime::spawn(async move {
        run_job(app, data_dir, wanted, force).await;
    });

    Ok(json!({ "started": true, "job": PWSH.job_json() }))
}

fn cancel() -> JsonValue {
    let running = PWSH.request_cancel();
    json!({ "cancelling": running, "job": PWSH.job_json() })
}

async fn run_job(app: tauri::AppHandle, data_dir: PathBuf, wanted: Option<String>, force: bool) {
    match install(&app, &data_dir, wanted, force).await {
        Ok((version, sha)) => {
            PWSH.finish(
                &app,
                Snapshot {
                    version: version.clone(),
                    ..Snapshot::idle("done")
                },
            )
            .await;
            crate::worker::log_line(&format!(
                "pwsh 运行时就绪：{version}（sha256 {}…）",
                &sha[..sha.len().min(12)]
            ));
        }
        Err(err) if err == dist_fetch::CANCELLED => {
            PWSH.finish(&app, Snapshot::stopped("cancelled", "已取消"))
                .await;
            crate::worker::log_line("pwsh 运行时下载已取消");
        }
        Err(err) => {
            PWSH.finish(&app, Snapshot::stopped("error", err.clone()))
                .await;
            crate::worker::log_line(&format!("pwsh 运行时安装失败：{err}"));
        }
    }
}

// ─────────────────────────── 主流程 ───────────────────────────

/// 下载临时物件的收尾：成功 / 取消 / 失败三条路都要收。
///
/// T-532 实测：取消之后盘上会留下 `.download/` 空目录（半截 `.part` 也被下载层删了，
/// 但目录还在）。原来只在「真的装完」的最后两行清，提前 return 就没人管了。
/// 这里把收尾挂到「离开 `install()`」上。只删**空**目录（`remove_dir` 而非
/// `remove_dir_all`）：里面要是还有别的东西，就不是这一次留下的，宁可不删。
struct DownloadCleanup<'a> {
    part: &'a Path,
    dir: &'a Path,
}

impl Drop for DownloadCleanup<'_> {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.part);
        let _ = fs::remove_dir(self.dir);
    }
}

/// 把 zip 下下来：直连不行就换备用转发（T-542）。
///
/// 换源时**丢掉 `.part` 从头下**。两个源理论上同一份字节，但转发站可能缓存着
/// 旧版本，拼出来必然是「摘要对不上而解压先炸」——那类账最难查（T-528 的血泪）。
/// 宁可重下 110 MiB，也不留一个半旧半新的文件。
///
/// 成功返回 `(sha256, 实际用的地址)`；`used_url` 要写进 `current.json`。
async fn fetch_zip(
    app: &tauri::AppHandle,
    client: &reqwest::Client,
    gate: &mut pwsh_fetch::SourceGate,
    url: &str,
    version: &str,
    part: &Path,
    progress_state: &std::sync::Mutex<(Instant, u64)>,
) -> Result<(String, String), String> {
    let mut last = String::new();
    for candidate in gate.order(url) {
        let mirrored = pwsh_fetch::is_mirrored(&candidate);
        let outcome = dist_fetch::download(
            client,
            &candidate,
            part,
            |received, total| {
                let mut state = progress_state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                state.1 = total;
                if received == 0 || state.0.elapsed() >= PROGRESS_INTERVAL {
                    state.0 = Instant::now();
                    drop(state);
                    PWSH.set_stage(app, "downloading", version, received, total, "");
                }
            },
            // 断线不是失败：`.part` 留着，下一次从断点接着下（T-528）。
            // 阶段仍是 downloading —— 用户看到的是「还在下」，只是多一句「在续传」，
            // 免得一次重试的十几秒静默被当成卡死。
            |attempts, resumed| {
                let total = {
                    let mut state = progress_state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.0 = Instant::now();
                    state.1
                };
                let note = if mirrored {
                    format!("备用转发：连接中断（第 {attempts} 次），正在续传…")
                } else {
                    format!("连接中断（第 {attempts} 次），正在续传…")
                };
                PWSH.set_stage(app, "downloading", version, resumed, total, &note);
            },
            || PWSH.cancel.load(Ordering::SeqCst),
        )
        .await;
        match outcome {
            Ok(hash) => {
                gate.note(&candidate);
                return Ok((hash, candidate.to_string()));
            }
            Err(err) if err == dist_fetch::CANCELLED => return Err(err),
            Err(err) => {
                let _ = fs::remove_file(part);
                if !mirrored {
                    // 换路得说出来：沉默地再试一次大包，用户只会看到进度条归零。
                    PWSH.set_stage(
                        app,
                        "downloading",
                        version,
                        0,
                        0,
                        "官方源连不上，改用备用转发…",
                    );
                }
                last = err;
            }
        }
    }
    Err(format!("下载失败（官方源与备用转发都试过）：{last}"))
}

/// 成功时返回 `(版本, zip 的 sha256)`。
async fn install(
    app: &tauri::AppHandle,
    data_dir: &Path,
    wanted: Option<String>,
    force: bool,
) -> Result<(String, String), String> {
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    fs::create_dir_all(&root)
        .map_err(|err| format!("创建运行时目录失败（{}）：{err}", root.display()))?;

    // 0. 已经有可用运行时、且没点名要别的版本、也不是「重新安装」→ 直接交差。
    if !force {
        if let Some(record) = dist_fetch::read_record(&root) {
            let exe = root.join(&record.version).join(PWSH_EXE_NAME);
            let same = wanted
                .as_deref()
                .map(|w| w.trim_start_matches('v') == record.version)
                .unwrap_or(true);
            if same && exe.is_file() {
                return Ok((record.version, String::new()));
            }
        }
    }

    let client = build_client()?;
    // 一轮安装共用一份取用口径：API 那步确认直连不通，后面的校验单和 110 MiB 大包
    // 就不该再各自等满超时（T-542）。
    let mut gate = pwsh_fetch::SourceGate::new();

    // 1. 版本：没点名就取最新正式版。
    let release = match wanted {
        Some(version) => Release::from_version(&version),
        None => pwsh_fetch::resolve_latest(&client, &mut gate).await?,
    };
    let version = release.version.clone();
    PWSH.set_stage(app, "resolving", &version, 0, 0, "");

    let zip_name = pwsh_fetch::zip_name(&version)?;
    PWSH.check_cancel()?;

    // 2. 哈希：先拿到官方校验单，再下包 —— 顺序反了就只能「下完再决定信不信」。
    //    拿不到校验单时这里直接 Err，绝不裸解压（T-527 §4.3）。
    let expected = pwsh_fetch::fetch_sha256(&client, &mut gate, &release.tag, &zip_name).await?;
    PWSH.check_cancel()?;

    // 3. 下载（边下边算，落 .part）。
    let download_dir = root.join(".download");
    fs::create_dir_all(&download_dir)
        .map_err(|err| format!("创建下载目录失败（{}）：{err}", download_dir.display()))?;
    let part = download_dir.join(format!("{zip_name}.part"));
    let _cleanup = DownloadCleanup {
        part: &part,
        dir: &download_dir,
    };
    // 进度节流放在这里而不是下载器内部：下载器只管「搬字节」，
    // 多久刷一次界面是编排层的事（PROGRESS_INTERVAL）。
    // 用 Mutex 而不是 Cell：两个回调都要跨 await 传给下载层，得是 Send。
    let progress_state = std::sync::Mutex::new((Instant::now() - PROGRESS_INTERVAL, 0u64));
    let (actual, used_url) = fetch_zip(
        app,
        &client,
        &mut gate,
        &pwsh_fetch::download_url(&release.tag, &zip_name),
        &version,
        &part,
        &progress_state,
    )
    .await?;
    if actual != expected {
        let _ = fs::remove_file(&part);
        return Err(format!(
            "校验失败：官方校验单写 {expected}，实际下载到 {actual}。文件已删除，可重试。"
        ));
    }

    // 4. 解压：先落到临时目录，成功后再整体换名。
    //    直接解到 `<version>/` 的话，中途失败会留下一个「看起来装好了」的目录。
    PWSH.check_cancel()?;
    PWSH.set_stage(app, "extracting", &version, 0, 0, "");
    let staging = root.join(format!(".staging-{version}"));
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    let zip_path = part.clone();
    let staging_for_task = staging.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // 官方包在「平铺 / 单层包装」之间换过形态，`extract` 已按条目形状判断；
        // `hoist_marker` 是给「以后又换了」留的活路（见 dist_fetch）。
        dist_fetch::extract(&zip_path, &staging_for_task)?;
        dist_fetch::hoist_marker(&staging_for_task, PWSH_EXE_NAME)
    })
    .await
    .map_err(|err| format!("解压任务异常：{err}"))??;
    PWSH.check_cancel()?;

    let target = root.join(&version);
    if target.exists() {
        // 覆盖安装（换版本）时旧目录要先清掉。目录正被跑着的 pwsh 占着时这里会失败，
        // 错误要能读懂 —— 那是「先关终端再来」的意思，不是「装坏了」。
        fs::remove_dir_all(&target).map_err(|err| {
            format!(
                "旧运行时目录删不掉（{}）：{err}。多半是它正在被使用，关掉用着 pwsh 的终端后再试。",
                target.display()
            )
        })?;
    }
    // 同 node：改名会被实时扫描/索引器夹住，交给 `place_dir` 退避重试 + 逐项移动兜底。
    crate::dist_fetch::place_dir(&staging, &target)
        .map_err(|err| format!("运行时目录落位失败（{}）：{err}", target.display()))?;

    // 5. 落位校验 + 写记录。**顺序不能反**：记录先写等于把半截目录当成可用运行时。
    let exe = target.join(PWSH_EXE_NAME);
    if !exe.is_file() {
        return Err(format!(
            "解压后没找到 {} —— 包结构与预期不符，已中止。",
            exe.display()
        ));
    }
    // 记下这包是官方源下的还是转发下的：以后用户报「装完跑不起来」时，
    // `current.json` 第一眼就能把问题范围砍一半。
    let via = if pwsh_fetch::is_mirrored(&used_url) {
        "v6.gh-proxy.org"
    } else {
        "direct"
    };
    let record = json!({
        "version": version,
        "source": "github.com/PowerShell/PowerShell",
        "via": via,
        "installedAt": chrono::Utc::now().to_rfc3339(),
        "sha256": actual,
    });
    dist_fetch::write_record(&root, &record)?;

    // 临时物件的删除交给 `_cleanup`（成功 / 取消 / 失败同一处收尾）。

    Ok((version, actual))
}

/// 卸载运行时。
///
/// 只动数据目录下的 `runtime/pwsh`：不碰系统装的 PowerShell 7，不碰 Windows
/// 自带的 5.1。删之前只保证「没有安装任务在跑」—— 有没有终端正用着它，
/// 由删除失败的那条可读错误兜住（Windows 上占用就删不掉）。
pub(crate) fn remove(data_dir: &Path) -> Result<JsonValue, String> {
    if PWSH.is_running() {
        return Err("运行时正在安装，等它结束或取消后再卸载".to_string());
    }
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    if root.exists() {
        fs::remove_dir_all(&root).map_err(|err| {
            format!(
                "删不掉运行时目录（{}）：{err}。多半是它正被使用，关掉用着 pwsh 的终端后再试。",
                root.display()
            )
        })?;
    }
    // 任务槽里上一次的结果（done / error）跟着清掉，否则界面会“卸了还报旧版本”。
    PWSH.clear();
    Ok(status(data_dir))
}

/// 从 messagepack 参数里读一个布尔。非布尔（含字符串 `"true"`）一律当假 ——
/// 渲染层来的值当不可信，跟 `runtime_node.rs` 同一口径。
fn arg_bool(args: &MpValue, key: &str) -> bool {
    let MpValue::Map(entries) = args else {
        return false;
    };
    entries
        .iter()
        .any(|(k, v)| k.as_str() == Some(key) && v.as_bool().unwrap_or(false))
}

