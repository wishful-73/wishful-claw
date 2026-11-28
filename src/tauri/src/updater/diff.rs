//! 差分下载：拿已安装版本的原包复用块，只请求缺的那些。
//!
//! 这一层**只有一条铁律**：任何前提不成立都返回 `Err`，由 [`super::transfer`]
//! 退回全量。不做「尽力而为」—— 半套差分拼出来的包看起来是完整的，只有
//! sha512 会说不符，而那时浪费的时间已经超过一次全量。
//!
//! ## 旧包从哪来
//!
//! 安装器装成功后会把**自己**拷进 `%USERPROFILE%\.wishful-claw\pending\setup-<版本>.exe`
//! （见 `nsis/installer.nsi` 的 `.onInstSuccess`）。所以「当前正在运行的版本」的
//! 原包一定在本地 —— 除非用户手动清过数据目录，那就走全量。
//!
//! 这个目录与文件名是跨两端的约定：NSIS 模板一份、这里一份。改一边必须改另一边，
//! 否则不会报错，只会安静地退回全量。

use std::io::{Seek, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha512};
use tauri::{AppHandle, Manager};

use super::blockmap::{self, BlockOp};
use super::manifest;
use super::state::{lock_arc, Inner};
use super::transfer::{emit_progress, verify_installer};

/// 已安装版本安装包的缓存目录（相对数据目录）。
const PENDING_DIR: &str = "pending";

/// 旧包文件名。带版本号：差分只对「当前版本 → 下一版本」有意义，
/// 拿 2.0.5 的包去配 2.0.9 的块表，能复用的块会少得可怜。
fn pending_package_name(version: &str) -> String {
    format!("setup-{version}.exe")
}

/// 找「当前正在运行的版本」的安装包。没有就返回 `None`（走全量）。
pub(super) fn installed_package(app: &AppHandle) -> Option<PathBuf> {
    let state = app.try_state::<crate::bridge::AppState>()?;
    let path = state
        .data_dir
        .join(PENDING_DIR)
        .join(pending_package_name(env!("CARGO_PKG_VERSION")));
    path.is_file().then_some(path)
}

/// 差分下载：拉块表 → 索引旧包 → 按计划复用/下载 → 落盘校验。
pub(super) async fn diff_transfer(
    app: &AppHandle,
    state: &std::sync::Arc<std::sync::Mutex<Inner>>,
    release: &manifest::ReleaseManifest,
    target: &Path,
    old_package: &Path,
) -> Result<(), String> {
    let endpoint = super::check::configured_endpoint(app).unwrap_or_default();
    let url = manifest::resolve_url(&endpoint, &release.file.url);
    let client = crate::http::build_client()?;

    // ① 块表：与安装包同目录、同名加 `.blockmap`。官网只要把它和包放一起。
    let response = client
        .get(format!("{url}.blockmap"))
        .header(reqwest::header::USER_AGENT, super::USER_AGENT)
        .send()
        .await
        .map_err(|err| format!("块表请求失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("块表不可用（HTTP {}）", response.status()));
    }
    let compressed = response
        .bytes()
        .await
        .map_err(|err| format!("块表读取失败：{err}"))?;
    let block_map = blockmap::parse(&compressed)?;

    // ② 旧包索引：用**同一套内容分块**重切旧包，得到 checksum → 偏移。
    let table = blockmap::create_table();
    let old = std::fs::read(old_package).map_err(|err| format!("旧安装包读取失败：{err}"))?;
    let index = blockmap::index_blocks(&old, &table);
    let ops = blockmap::plan_transfer(&block_map, &index);

    // ③ 先核对总长：块表的和必须等于清单里的 size。不等就别浪费流量了 ——
    //    这说明发布侧的清单与块表不是同一次产出。
    let total = block_map.total_size();
    if total == 0 {
        return Err("块表是空的".to_string());
    }
    if release.file.size > 0 && total != release.file.size {
        return Err(format!(
            "块表总长 {total} 与清单 {} 不一致",
            release.file.size
        ));
    }

    {
        let mut guard = lock_arc(state);
        guard.total = Some(total);
        guard.declared_installer_size = Some(total);
    }

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(target)
        .map_err(|err| format!("创建临时文件失败：{err}"))?;
    // 先撑到目标长度：后面按偏移随机写，短文件上 seek 越过末尾会留下空洞。
    file.set_len(total)
        .map_err(|err| format!("预分配文件失败：{err}"))?;

    let mut hasher = Sha512::new();

    // ops 按目标偏移升序且不重叠 —— 所以 hasher 按执行顺序喂进去，就是整个文件
    // 的字节顺序。这一点是 `plan_transfer` 的契约，改了它这里必须跟着改
    // （`assembling_ops_reproduces_new_package` 钉的就是这条）。
    for op in ops {
        match op {
            BlockOp::Copy {
                target: at,
                source,
                size,
            } => {
                let end = source as usize + size as usize;
                let slice = old
                    .get(source as usize..end)
                    .ok_or_else(|| "旧包索引越界".to_string())?;
                file.seek(std::io::SeekFrom::Start(at))
                    .map_err(|err| format!("定位写盘失败：{err}"))?;
                file.write_all(slice)
                    .map_err(|err| format!("写临时文件失败：{err}"))?;
                hasher.update(slice);
                emit_progress(app, state, slice.len(), Some(total));
            }
            BlockOp::Fetch { target: at, size } => {
                fetch_range(
                    &client, &url, &mut file, at, size, &mut hasher, app, state, total,
                )
                .await?;
            }
        }
    }

    file.flush()
        .map_err(|err| format!("写临时文件失败：{err}"))?;
    drop(file);

    verify_installer(target, release, hasher)
}

/// 下一个区间（HTTP Range）。
///
/// 只接受 `206 Partial Content`：服务器忽略 Range 时返回的是 `200` + 整个文件，
/// 照写就会在错误的偏移上覆盖出一个坏包 —— 而且它「看起来下载成功了」。
#[allow(clippy::too_many_arguments)]
async fn fetch_range(
    client: &reqwest::Client,
    url: &str,
    file: &mut std::fs::File,
    at: u64,
    size: u64,
    hasher: &mut Sha512,
    app: &AppHandle,
    state: &std::sync::Arc<std::sync::Mutex<Inner>>,
    total: u64,
) -> Result<(), String> {
    let last = at + size - 1;
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, super::USER_AGENT)
        .header(reqwest::header::RANGE, format!("bytes={at}-{last}"))
        .send()
        .await
        .map_err(|err| format!("分段下载失败：{err}"))?;

    let status = response.status();
    if status != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(format!("服务器不支持分段下载（HTTP {status}）"));
    }

    file.seek(std::io::SeekFrom::Start(at))
        .map_err(|err| format!("定位写盘失败：{err}"))?;

    let mut response = response;
    let mut written = 0u64;

    loop {
        let chunk = response
            .chunk()
            .await
            .map_err(|err| format!("分段下载中断：{err}"))?;
        let Some(chunk) = chunk else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        file.write_all(&chunk)
            .map_err(|err| format!("写临时文件失败：{err}"))?;
        hasher.update(&chunk);
        written += chunk.len() as u64;
        emit_progress(app, state, chunk.len(), Some(total));
    }

    if written != size {
        return Err(format!("分段长度不符：要 {size} 字节，实得 {written}"));
    }

    Ok(())
}
