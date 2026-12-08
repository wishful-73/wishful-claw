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
    let base = data_dir().join("runtime").join("node");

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
    if let Ok(entries) = std::fs::read_dir(&base) {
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

/// 试跑一份 node：能启动、退出码 0、主版本不低于下限。
///
/// 为什么非要真跑一次（T-564 §5）：「文件在」不等于「能用」——
/// 路径可能指向已卸载版本的残骸、或被杀软挂起的进程。
///
/// T-606（2026-12-08）：`node.exe` 是 console 子系统程序，壳是无控制台的 GUI 进程 ——
/// 不设 `CREATE_NO_WINDOW` 时 Windows 会**为每一次试跑新建一个控制台窗口**。
/// `local_node_candidates()` 会给出好几个候选（PATH 每个目录 + 常见安装位置），
/// 于是冷启动时屏幕上「一大堆黑窗一闪而过」。`proc::hide_console` 就是为这件事建的，
/// 本函数以前漏了它。
fn probe_node(path: &Path) -> bool {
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
        Err(_) => return false,
    };

    let deadline = std::time::Instant::now() + NODE_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return false;
                }
                let mut output = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    if stdout.read_to_string(&mut output).is_err() {
                        return false;
                    }
                }
                return parse_major(&output).map_or(false, |major| major >= MIN_NODE_MAJOR);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => return false,
        }
    }
}

fn push_if_file(out: &mut Vec<PathBuf>, candidate: PathBuf) {
    if candidate.is_file() && !out.iter().any(|existing| existing == &candidate) {
        out.push(candidate);
    }
}

/// 本机 node 的候选**绝对路径**（T-564 §5.2）。
///
/// 这不是「依赖操作系统 PATH」，而是**把 PATH 当成一份候选清单，自己解出绝对路径**：
/// 旧的第 4 顺位是 spawn 字面量 `node`，我们不知道 OS 选了谁、也解释不了失败；
/// 这里每一条都是可打印、可试跑、可报错的。
///
/// 顺序：PATH 里出现的先后 → 常见安装位置（刚装完还没重开终端时 PATH 里没有它）。
fn local_node_candidates() -> Vec<PathBuf> {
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
                push_if_file(
                    &mut out,
                    PathBuf::from(root).join("nodejs").join(NODE_EXE_NAME),
                );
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
    } else {
        for dir in ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"] {
            push_if_file(&mut out, Path::new(dir).join(NODE_EXE_NAME));
        }
    }

    out
}

/// 逐个试跑本机候选，第一个跑通的用（§5.1 第 2 顺位）。
fn resolve_local_node() -> Option<String> {
    for candidate in local_node_candidates() {
        if probe_node(&candidate) {
            crate::log::log_line(&format!("本机 node 试跑通过：{}", candidate.display()));
            return Some(candidate.to_string_lossy().to_string());
        }
        crate::log::log_line(&format!(
            "本机 node 试跑未通过（版本低于 {MIN_NODE_MAJOR} / 跑不起来 / 超过 3s）：{}，看下一个候选",
            candidate.display()
        ));
    }
    None
}

/// 进程内缓存（§5.3）：一次进程只探一遍，不要每建一个 sidecar 都拉一串子进程。
fn cached_local_node() -> Option<String> {
    static CACHE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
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
pub(super) fn resolve_node_with_source() -> Option<(String, NodeSource)> {
    let explicit = std::env::var("WISHFUL_CLAW_NODE").ok();
    let explicit_is_set = explicit.as_deref().map_or(false, |raw| !raw.trim().is_empty());

    // 显式指定就直接用，不去探本机 —— 探一轮要起若干子进程，没必要。
    let local = if explicit_is_set { None } else { cached_local_node() };
    let data_runtime = resolve_data_runtime_node().map(|p| p.to_string_lossy().to_string());
    let bundled = std::env::current_exe().ok().and_then(|exe| {
        let dir = exe.parent()?;
        let candidate = dir.join("sidecar").join(NODE_EXE_NAME);
        candidate.is_file().then(|| candidate.to_string_lossy().to_string())
    });

    pick_node(explicit.as_deref(), local, data_runtime, bundled)
}
