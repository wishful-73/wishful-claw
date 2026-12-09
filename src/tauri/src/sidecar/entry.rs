//! sidecar 入口与 node 可执行文件的**解析**（T-150 / T-157）。
//!
//! ## 查找顺序里的两个坑
//!
//! 1. **源码树必须排在 exe 旁边之前**。Tauri 构建会把 `bundle.resources` 拷进
//!    `target/{debug,release}/sidecar/`，于是 dev 壳的 `exe.parent()/sidecar/` 里
//!    躺着一份**过期快照**。名字表把 exe 段排前面时，症状是「`dev:tauri` 里明明
//!    重建了 dist，壳跑的还是旧代码，新方法一个都没注册」。
//! 2. **dev 段只认 `dist/`**。`src/sidecar/runtime.mjs` 是未打包源码，
//!    它 `import '../main/channels/…'` 指向 `.ts`，纯 Node 跑不起来。

use std::path::{Path, PathBuf};

// ───────────────────────────── 入口解析 ─────────────────────────────

/// 解析 sidecar 入口脚本。
///
/// 查找顺序：
/// 1. `WISHFUL_CLAW_SIDECAR_ENTRY`（诊断 / 反向验证用）
/// 2. 源码树 `src/sidecar/dist/runtime.mjs`（dev，构建产物）
/// 3. 可执行文件旁边 `<exe>/sidecar/runtime.mjs`（装机版）
/// 4. 源码树 `skeleton.mjs` —— 步骤 1 的协议骨架，**只在真运行时缺失时兜底**
///
/// **真运行时优先**（T-157 改）。此前默认是骨架，理由是「步骤 3 真机验收没过」；
/// 现在 `plugin:exec`（T-154）、收消息回流（T-155）、飞书扫码绑定（T-156）
/// 都在 `runtime.mjs` 里且已实测通 —— 继续默认骨架等于「能配置不能启动」，
/// 渠道永远不可用。要退回诊断基线就显式设 `WISHFUL_CLAW_SIDECAR_ENTRY=skeleton.mjs`。
///
/// **源码树必须排在 exe 旁边之前**（这条踩过）：Tauri 构建时会把
/// `bundle.resources` 拷进 `target/{debug,release}/sidecar/`，于是 dev 壳的
/// `exe.parent()/sidecar/` 里躺着一份**过期快照**。名字表把 exe 段排前面时，
/// 症状是「`dev:tauri` 里明明重建了 dist，壳跑的还是旧代码，新方法一个都没注册」。
/// 装机版上 `CARGO_MANIFEST_DIR` 指向构建机路径、`is_file()` 为假，自然落到 exe 段。
///
/// **dev 段只认 `dist/`**：`src/sidecar/runtime.mjs` 是**未打包源码**，
/// 它 `import '../main/channels/…'` 指向 `.ts`，纯 Node 跑不起来。
///
/// 都找不到返回 `None` —— 调用方据此说「渠道运行时未安装」，
/// 而不是启动一个必然失败的进程刷一屏错误。
pub fn resolve_entry() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WISHFUL_CLAW_SIDECAR_ENTRY") {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Some(path);
        }
    }

    let dev_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("sidecar");
    for name in [Path::new("dist").join("runtime.mjs"), Path::new("dist").join("main.mjs")] {
        let dev_path = dev_dir.join(name);
        if dev_path.is_file() {
            return Some(dev_path);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 装机版：resources 里只有打包好的 bundle，没有源码，所以不会误命中。
            for base in [dir.join("sidecar"), dir.join("resources").join("sidecar")] {
                for name in ["runtime.mjs", "main.mjs"] {
                    let candidate = base.join(name);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }

    // 兜底：源码树的骨架（协议验证用）
    let skeleton = dev_dir.join("skeleton.mjs");
    if skeleton.is_file() {
        return Some(skeleton);
    }

    None
}

/// 打包后 node 可执行文件的名字。
const NODE_EXE_NAME: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// 数据目录。`main` 的 startup 已经把它写进环境变量，这里优先读它，
/// 读不到才走 `data_dir::resolve_data_dir`（它带着「不许解析到正式库」的守卫，
/// 在 sidecar 启动路径上引发 `exit(2)` 不合适，所以只在环境变量缺失时用）。
fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("WISHFULCLAW_DATA_DIR") {
        return PathBuf::from(dir);
    }
    crate::data_dir::resolve_data_dir(crate::data_dir::resolve_is_dev())
}

/// 数据目录下的运行时（T-526）：`<数据目录>/runtime/node/<版本>/node.exe`。
///
/// 版本只有一个真相：`runtime/node/current.json` 的 `version`（下载 / 更新落地时写）。
/// **没有记录就不猜版本**——猜错的后果是启动了一个半旧解释器，比报错难查。
/// 唯一容忍：目录下恰好只有**一个**版本子目录且有 `node.exe`（手工放进去的情形），
/// 认它；多于一个就视为不确定，继续走后面的老路径。
fn resolve_data_runtime_node() -> Option<PathBuf> {
    runtime_node_exe_at(&data_dir().join("runtime").join("node"))
}

/// **任意**数据目录下 `runtime/node` 那份解释器（T-526 布局）。
///
/// 抽出来是为了 T-625：同族应用装的那份对我们是
/// `~/.wishful-work/runtime/node/<版本>/node.exe`，判据与自家目录里那份**一模一样**，
/// 不该写第二套猜测。
fn runtime_node_exe_at(base: &Path) -> Option<PathBuf> {
    if let Ok(raw) = std::fs::read_to_string(base.join("current.json")) {
        match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(json) => {
                if let Some(version) = json.get("version").and_then(|v| v.as_str()) {
                    let exe = base.join(version).join(NODE_EXE_NAME);
                    if exe.is_file() {
                        return Some(exe);
                    }
                    crate::log::log_line(&format!(
                        "runtime 记录指向 {version}，但 {} 不在，继续找下一顺位",
                        exe.display()
                    ));
                }
            }
            Err(error) => crate::log::log_line(&format!(
                "runtime/node/current.json 解析失败（{error}），继续找下一顺位"
            )),
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(base) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let exe = entry.path().join(NODE_EXE_NAME);
            if exe.is_file() {
                candidates.push(exe);
            }
        }
    }
    match candidates.len() {
        1 => candidates.pop(),
        0 => None,
        count => {
            crate::log::log_line(&format!(
                "runtime/node 下有 {count} 个版本且无 current.json，不猜版本，继续找下一顺位"
            ));
            None
        }
    }
}

/// node 到底从哪一份拿到的（T-564 判据 3）。
///
/// 为什么需要它：数据目录 runtime 与本机已装的那份在日志里只差一行路径，
/// 而旧的「字面量 `node`」**根本不包含路径**。
/// 于是「干净机器 runtime 没准备好、碰巧系统装了 node」这种现场会伪装成一切正常 ——
/// 这正是 T-550 / T-553 / T-554 那批「这台能用那台不能用」查不出来的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeSource {
    /// 1. `WISHFUL_CLAW_NODE` 显式指定
    Explicit,
    /// 2. 本机已装：我们自己去 PATH / 常见安装位置解析出**绝对路径**并试跑通过
    LocalInstalled,
    /// 3. `<数据目录>/runtime/node/<版本>/node.exe`
    DataRuntime,
    /// 4. `<exe>/sidecar/node.exe`（老布局）
    Bundled,
}

impl NodeSource {
    pub fn label(self) -> &'static str {
        match self {
            NodeSource::Explicit => "WISHFUL_CLAW_NODE 显式指定",
            NodeSource::LocalInstalled => "本机已装（自动检索 + 试跑通过）",
            NodeSource::DataRuntime => "数据目录 runtime",
            NodeSource::Bundled => "安装目录 sidecar",
        }
    }

    /// 给前端 / 日志用的稳定标识（T-625 §四）：`explicit` / `local` / `data` / `bundled`。
    ///
    /// 不用 `label()` 当地面：那是给人看的中文句子，前端要靠它分支（就绪与否）。
    pub fn key(self) -> &'static str {
        match self {
            NodeSource::Explicit => "explicit",
            NodeSource::LocalInstalled => "local",
            NodeSource::DataRuntime => "data",
            NodeSource::Bundled => "bundled",
        }
    }
}

/// 本机 node 的最低主版本（T-564 §5.3）。
///
/// 18 已 EOL；市场插件的 postinstall 对老版本直接报语法错，
/// 用老解释器跑出来的故障看着像我们的 bug，其实不是。
pub(super) const MIN_NODE_MAJOR: u64 = 20;

/// 试跑一份 node 的上限（§5.3）：正常 `node -v` 几十毫秒，
/// 超过 3 s 说明那份解释器本身有问题（杀软挂起 / 残余进程），宁可判失败也不要卡启动。
const NODE_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// `node -v` 的输出（`v26.13.1`）→ 主版本号。认不出返回 `None`。
pub(super) fn parse_major(version_output: &str) -> Option<u64> {
    let digits: String = version_output
        .trim()
        .trim_start_matches('v')
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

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
fn probe_node_version(path: &Path) -> Option<String> {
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
fn local_node_candidates(own_runtime_base: &Path) -> Vec<PathBuf> {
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
        if let Some(exe) = runtime_node_exe_at(&base) {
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

/// 逐个试跑本机候选，第一个跑通的用（§5.1 第 2 顺位）。返回 `(路径, 版本号)`。
fn resolve_local_node() -> Option<(String, String)> {
    let own = data_dir().join("runtime").join("node");
    for candidate in local_node_candidates(&own) {
        let usable = probe_node_version(&candidate).filter(|version| {
            parse_major(version).map_or(false, |major| major >= MIN_NODE_MAJOR)
        });
        if let Some(version) = usable {
            crate::log::log_line(&format!(
                "本机 node 试跑通过：{}（{version}）",
                candidate.display()
            ));
            return Some((candidate.to_string_lossy().to_string(), version));
        }
        crate::log::log_line(&format!(
            "本机 node 试跑未通过（版本低于 {MIN_NODE_MAJOR} / 跑不起来 / 超过 3s）：{}，看下一个候选",
            candidate.display()
        ));
    }
    None
}

/// 进程内缓存（§5.3）：一次进程只探一遍，不要每建一个 sidecar 都拉一串子进程。
fn cached_local_node() -> Option<(String, String)> {
    static CACHE: std::sync::OnceLock<Option<(String, String)>> = std::sync::OnceLock::new();
    CACHE.get_or_init(resolve_local_node).clone()
}

/// 从各顺位的候选里选一条（纯函数，无 IO）。
///
/// 顺序（T-564 §5.1）：
/// 1. `WISHFUL_CLAW_NODE`（诊断 / 离线手动指定）
/// 2. 本机已装（已试跑通过）
/// 3. 数据目录 runtime（按需下载的落点，与安装目录解耦，升级不丢）
/// 4. 可执行文件旁边 `<exe>/sidecar/node.exe`（老安装的布局，兼容保留）
///
/// 全都落空返回 `None` —— 调用方据此**不 spawn**，报「未准备 Node 运行时」并给一键准备入口。
/// 旧实现在这里返回字面量 `node` 让 OS 去猜，正是 T-564 要去掉的那条。
///
/// 把选择拆出来是为了能断言：顺位顺序是**约定的行为**，不是实现细节。
/// 而「先看环境变量、再本机、再数据目录、再安装目录」这个顺序一旦改错，
/// 表现就是「用户明明选了运行时，实际用的却是另一份」，不报错也看不出来。
///
/// `explicit` 全空格或者 `None` 视为「没指定」（环境变量空串不是指定）。
pub(super) fn pick_node(
    explicit: Option<&str>,
    local_installed: Option<String>,
    data_runtime: Option<String>,
    bundled: Option<String>,
) -> Option<(String, NodeSource)> {
    if let Some(raw) = explicit {
        if !raw.trim().is_empty() {
            return Some((raw.to_string(), NodeSource::Explicit));
        }
    }
    if let Some(local) = local_installed {
        return Some((local, NodeSource::LocalInstalled));
    }
    if let Some(runtime) = data_runtime {
        return Some((runtime, NodeSource::DataRuntime));
    }
    if let Some(bundled) = bundled {
        return Some((bundled, NodeSource::Bundled));
    }
    None
}

/// 与旧 `resolve_node()` 同一条顺位，但把「命中哪一顺位」也带出来（T-564）。
///
/// 为什么不再保留一个不带 source 的 `resolve_node()` 同名包装：两套实现（哪怕一个是转发）
/// 迟早会漂 —— 而这里漂的后果是「日志说是 A，实际用 B」。所以只留一个入口。
///
/// 全落空返回 `None`：**不给字面量 `node` 兜底**（见 `pick_node`）。
pub(crate) fn resolve_node_with_source() -> Option<(String, NodeSource)> {
    let explicit = std::env::var("WISHFUL_CLAW_NODE").ok();
    let explicit_is_set = explicit.as_deref().map_or(false, |raw| !raw.trim().is_empty());

    // 显式指定就直接用，不去探本机 —— 探一轮要起若干子进程，没必要。
    let local = if explicit_is_set {
        None
    } else {
        cached_local_node().map(|(path, _)| path)
    };
    let data_runtime = resolve_data_runtime_node().map(|p| p.to_string_lossy().to_string());
    let bundled = std::env::current_exe().ok().and_then(|exe| {
        let dir = exe.parent()?;
        let candidate = dir.join("sidecar").join(NODE_EXE_NAME);
        candidate.is_file().then(|| candidate.to_string_lossy().to_string())
    });

    pick_node(explicit.as_deref(), local, data_runtime, bundled)
}

/// 一份 node 的版本标签（`v22.11.0`）；跑不起来 / 认不出 / 低于下限返回 `None`。
///
/// 给状态页用（T-625 §四）：`exe` 是「实际会用的那一份」，前端要能显示它的版本。
/// 结果只记住**上一个**问过的路径：状态页就问同一个，不必每次开市场都多起一个子进程。
pub(crate) fn node_version_label(exe: &str) -> Option<String> {
    static LAST: std::sync::Mutex<Option<(String, Option<String>)>> = std::sync::Mutex::new(None);
    if let Ok(cache) = LAST.lock() {
        if let Some((path, version)) = cache.as_ref() {
            if path == exe {
                return version.clone();
            }
        }
    }
    let version = probe_node_version(Path::new(exe))
        .filter(|raw| parse_major(raw).map_or(false, |major| major >= MIN_NODE_MAJOR));
    if let Ok(mut cache) = LAST.lock() {
        *cache = Some((exe.to_string(), version.clone()));
    }
    version
}
