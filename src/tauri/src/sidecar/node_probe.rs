//! 本机 node 的**候选表与试跑**（T-564 §5 / T-625 §四）—— 从 `entry.rs` 拆出。
//!
//! 为什么单独一个文件：候选表这一半只关心「路径从哪来、跑不跑得起来」，
//! 与 `entry.rs` 的「顺位怎么排、谁先谁后」是两件事。混在一起时 `entry.rs`
//! 一路涨到 500 行以上，门禁开始替我们喊停 —— 而那时候改哪一半都要先读完另一半。
//!
//! 顺位本身（环境变量 → 本机 → 数据目录 → 安装目录）仍留在 `entry.rs` 的 `pick_node`：
//! 那是**约定的行为**，不是实现细节，得能一眼看全。

use std::path::{Path, PathBuf};

/// 打包后 node 可执行文件的名字。
pub(super) const NODE_EXE_NAME: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// 试跑一份 node 的上限（§5.3）：正常 `node -v` 几十毫秒，
/// 超过 3 s 说明那份解释器本身有问题（杀软挂起 / 残余进程），宁可判失败也不要卡启动。
const NODE_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// 试跑一份 node，成功时返回它自报的版本号（`v22.11.0`）。
///
/// 为什么非要真跑一次（T-564 §5）：「文件在」不等于「能用」——
/// 路径可能指向已卸载版本的残骸、或被杀软挂起的进程。
///
/// T-606（2026-12-08）：`node.exe` 是 console 子系统程序，壳是无控制台的 GUI 进程 ——
/// 不设 `CREATE_NO_WINDOW` 时 Windows 会**为每一次试跑新建一个控制台窗口**。
/// `local_node_candidates()` 会给出好几个候选（PATH 每个目录 + 常见安装位置），
/// 于是冷启动时屏幕上「一大堆黑窗一闪而过」。`proc::hide_console` 就是为这件事建的，
/// 本函数以前漏了它。
///
/// T-625：返回值从 `bool` 改成版本号 —— 状态页要说清「用的是哪一份、什么版本」，
/// 而这一步本来就把版本读出来了，不额外再跑一次。
pub(super) fn probe_node_version(path: &Path) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(path);
    // T-606：隐藏控制台。只影响「分不分配窗口」，不影响标准流（全部走管道）。
    crate::proc::hide_console(&mut cmd);
    let mut child = match cmd
        .arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return None,
    };

    let deadline = std::time::Instant::now() + NODE_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut output = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    if stdout.read_to_string(&mut output).is_err() {
                        return None;
                    }
                }
                let trimmed = output.trim();
                return (!trimmed.is_empty()).then(|| trimmed.to_string());
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

fn push_if_file(out: &mut Vec<PathBuf>, candidate: PathBuf) {
    if candidate.is_file() && !out.iter().any(|existing| existing == &candidate) {
        out.push(candidate);
    }
}

/// 本机 node 的候选**绝对路径**（T-564 §5.2，T-625 扩表）。
///
/// 这不是「依赖操作系统 PATH」，而是**把 PATH 当成一份候选清单，自己解出绝对路径**：
/// 旧的第 4 顺位是 spawn 字面量 `node`，我们不知道 OS 选了谁、也解释不了失败；
/// 这里每一条都是可打印、可试跑、可报错的。
///
/// 顺序：PATH 里出现的先后 → 常见安装位置（刚装完还没重开终端时 PATH 里没有它）
/// → 版本管理器落点（nvm / volta / fnm / scoop / choco，T-625 §四）
/// → **同族应用的数据目录 runtime**（work 装的那份不能逼 claw 再下一遍）。
///
/// `own_runtime_base` 是**自家** `<数据目录>/runtime/node`：它要走第 3 顺位
/// （`DataRuntime`），不能混进「本机已装」里 —— 否则日志里分不清「我们下的」和「别处的」。
pub(super) fn local_node_candidates(own_runtime_base: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();

    if let Some(raw) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&raw) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            push_if_file(&mut out, dir.join(NODE_EXE_NAME));
        }
    }

    if cfg!(windows) {
        for base in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(base) {
                push_if_file(&mut out, PathBuf::from(root).join("nodejs").join(NODE_EXE_NAME));
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            push_if_file(
                &mut out,
                PathBuf::from(local)
                    .join("Programs")
                    .join("nodejs")
                    .join(NODE_EXE_NAME),
            );
        }
        push_version_manager_candidates(&mut out);
    } else {
        for dir in ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"] {
            push_if_file(&mut out, Path::new(dir).join(NODE_EXE_NAME));
        }
    }

    for sibling in sibling_runtime_candidates(own_runtime_base) {
        push_if_file(&mut out, sibling);
    }

    out
}

/// 同族应用的候选数据目录名（T-625 §六-1，2026-12-09 已定：**互认**）。
///
/// 正式版与 dev 各一份，跨应用（work / claw）也互认 —— 用户机器上
/// 「在 work 里装过一次 node」不该让 claw 再下一遍几十 MB。
const SIBLING_DATA_DIR_NAMES: [&str; 4] = [
    ".wishful-work",
    ".wishful-work-dev",
    ".wishful-claw",
    ".wishful-claw-dev",
];

/// 同族应用 `runtime/node` 下那份解释器（不在 PATH 里，只能靠固定位置认）。
fn sibling_runtime_candidates(own_runtime_base: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    else {
        return out;
    };
    for name in SIBLING_DATA_DIR_NAMES {
        let base = home.join(name).join("runtime").join("node");
        if base == own_runtime_base {
            continue;
        }
        if let Some(exe) = super::entry::runtime_node_exe_at(&base) {
            push_if_file(&mut out, exe);
        }
    }
    out
}

/// 版本管理器的落点（Windows）：这些目录都不在 PATH 里，或只在用户自己的 shell 里。
fn push_version_manager_candidates(out: &mut Vec<PathBuf>) {
    let env_path = |key: &str| std::env::var_os(key).map(PathBuf::from);

    // volta：`%LOCALAPPDATA%\Volta\bin`
    if let Some(local) = env_path("LOCALAPPDATA") {
        push_if_file(out, local.join("Volta").join("bin").join(NODE_EXE_NAME));
    }

    // nvm-windows：`%NVM_HOME%`（默认 `%APPDATA%\nvm`）下是版本目录，
    // `current` 是链接。先试 `current`，再把版本目录按名字倒序排一遍（v24 在 v22 前）。
    if let Some(appdata) = env_path("APPDATA") {
        let root = env_path("NVM_HOME").unwrap_or_else(|| appdata.join("nvm"));
        push_if_file(out, root.join("current").join(NODE_EXE_NAME));
        push_version_dirs(out, &root);
    }

    // fnm：`%APPDATA%\fnm\aliases\default`
    if let Some(appdata) = env_path("APPDATA") {
        push_if_file(
            out,
            appdata
                .join("fnm")
                .join("aliases")
                .join("default")
                .join(NODE_EXE_NAME),
        );
    }

    // scoop：`%SCOOP%\shims`（默认为 `%USERPROFILE%\scoop`），以及 apps 里两份
    if let Some(home) = env_path("USERPROFILE") {
        let scoop = env_path("SCOOP").unwrap_or_else(|| home.join("scoop"));
        push_if_file(out, scoop.join("shims").join(NODE_EXE_NAME));
        for app in ["nodejs", "nodejs-lts"] {
            push_if_file(
                out,
                scoop.join("apps").join(app).join("current").join(NODE_EXE_NAME),
            );
        }
    }

    // chocolatey：shim 在 `\ProgramData\chocolatey\bin`
    let program_data = env_path("ProgramData").unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    push_if_file(out, program_data.join("chocolatey").join("bin").join(NODE_EXE_NAME));
}

/// 目录下若干版本子目录里的 `node.exe`，按名字**倒序**（新的优先）。
fn push_version_dirs(out: &mut Vec<PathBuf>, root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort();
    dirs.reverse();
    for dir in dirs {
        push_if_file(out, dir.join(NODE_EXE_NAME));
    }
}
