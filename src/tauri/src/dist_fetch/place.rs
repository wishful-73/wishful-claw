//! 「解压完的暂存目录 → 正式版本目录」这一步（T-554 从 `dist_fetch` 拆出）。
//!
//! 单独成文的原因：它守的是 Windows 特有的一条坑 —— **目录整体改名会被句柄夹住**。
//! 刚解压出来的运行时里全是 exe/dll，安全软件实时扫描、系统索引器、甚至用户自己
//! 开着资源管理器，都可能在这几秒里持有 staging 里的东西，于是 `fs::rename` 返回
//! `ERROR_ACCESS_DENIED(5)`，用户看到「拒绝访问」，实际只是扫描器还没松手。
//!
//! 拆在这里的另一个好处：这条策略（重试次数、退避节奏、兜底方式）以后要调，
//! 只碰这一个文件，不会牵连下载与解压。

use std::fs;
use std::path::Path;
use std::time::Duration;

/// 目录改名被拒时的重试次数。
///
/// 占用方是毫秒级的瞬时扫描，退避几轮足够；再多就是在拖慢失败反馈。
const PLACE_RETRIES: u32 = 6;

/// 把解压好的暂存目录整体落位到 `target`。
///
/// 分两步：
/// 1. 改名，失败则退避重试（占用是瞬时的，绝大多数情况这里就过去了）；
/// 2. 仍失败则退到**逐项移动** —— 它不需要目录级改名，绕开被夹住的目录句柄，
///    只有某一个文件被独占时才可能失败，而那种文件通常就是元凶，错误里带得出名字。
///
/// 失败时会把「第一次的 os error」拼进错误串：下次再有用户报，`5`/`32`/`183`
/// 能一眼分辨是占用、被使用还是目标已存在。
///
/// 无论成败都不留半截 `target`：它比没有更坏，会让下一次「已装好」的判据看走眼。
pub(crate) fn place_dir(staging: &Path, target: &Path) -> Result<(), String> {
    let mut first: Option<std::io::Error> = None;
    for attempt in 0..=PLACE_RETRIES {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(120 * u64::from(attempt)));
        }
        match fs::rename(staging, target) {
            Ok(()) => return Ok(()),
            Err(err) => {
                if first.is_none() {
                    first = Some(err);
                }
            }
        }
    }
    let code = first
        .as_ref()
        .and_then(std::io::Error::raw_os_error)
        .map(|code| code.to_string())
        .unwrap_or_else(|| "?".to_string());
    match move_tree(staging, target) {
        Ok(()) => {
            let _ = fs::remove_dir_all(staging);
            Ok(())
        }
        Err(err) => {
            let _ = fs::remove_dir_all(target);
            let _ = fs::remove_dir_all(staging);
            Err(format!(
                "{err}（目录改名失败 os error {code}，改用逐项移动也没成功）"
            ))
        }
    }
}

/// 逐项移动一棵目录树。同卷下文件级 `rename` 是原子的，不会再撞上目录级占用。
fn move_tree(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|err| format!("创建 {} 失败：{err}", to.display()))?;
    let entries = fs::read_dir(from).map_err(|err| format!("遍历 {} 失败：{err}", from.display()))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("遍历 {} 失败：{err}", from.display()))?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        let is_dir = entry
            .file_type()
            .map(|kind| kind.is_dir())
            .unwrap_or(false);
        if is_dir {
            move_tree(&src, &dst)?;
        } else {
            fs::rename(&src, &dst).map_err(|err| format!("移动 {} 失败：{err}", src.display()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一棵「解压后」的小树：一个顶层文件 + 一个子目录。
    fn make_staging(root: &Path) -> std::path::PathBuf {
        let staging = root.join(".staging-v1");
        fs::create_dir_all(staging.join("npm")).unwrap();
        fs::write(staging.join("node.exe"), b"x").unwrap();
        fs::write(staging.join("npm/npm.cmd"), b"y").unwrap();
        staging
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("ww-place-{name}-{stamp}"))
    }

    #[test]
    fn moves_tree_and_clears_staging() {
        // 落位是「装好」的最后一道门：内容要完整搬过去，暂存目录不能留。
        let root = scratch("ok");
        let staging = make_staging(&root);
        let target = root.join("v1");

        place_dir(&staging, &target).expect("落位应成功");

        assert!(target.join("node.exe").is_file());
        assert!(target.join("npm/npm.cmd").is_file(), "子目录要一起搬过去");
        assert!(!staging.exists(), "暂存目录应在落位后清掉");
        let _ = fs::remove_dir_all(&root);
    }

    /// 改名被占有时的兜底。
    ///
    /// 真实场景：安全软件实时扫描或索引器把 staging 夹住，`fs::rename` 返回
    /// ERROR_ACCESS_DENIED(5)。这里用共享锁把目录夹死复刻那个状态，
    /// 验证「退避重试 → 逐项移动」能把内容完整落位。
    #[cfg(windows)]
    #[test]
    fn falls_back_when_dir_rename_is_denied() {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ：允许别人读（所以能遍历），但不允许改名/删除。
        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

        let root = scratch("held");
        let staging = make_staging(&root);
        let target = root.join("v1");

        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&staging)
            .expect("应能打开暂存目录句柄");

        // 前提：目录被夹住时直接改名确实不行，否则这个测试测不到兜底。
        assert!(
            fs::rename(&staging, &target).is_err(),
            "句柄占住时目录改名应当失败"
        );

        place_dir(&staging, &target).expect("应靠逐项移动完成落位");
        assert!(target.join("node.exe").is_file());
        assert!(target.join("npm/npm.cmd").is_file());

        drop(held);
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_dir_all(&root);
    }
}
