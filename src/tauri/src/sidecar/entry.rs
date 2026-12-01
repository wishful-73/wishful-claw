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

/// 解析 node 可执行文件。
///
/// 顺序（T-526 改）：
/// 1. `WISHFUL_CLAW_NODE`（诊断 / 用户手动指定的离线运行时）
/// 2. **数据目录 runtime**（按需下载的落点，与安装目录解耦，升级不丢）
/// 3. 可执行文件旁边 `<exe>/sidecar/node.exe`（老安装的布局，兼容保留）
/// 4. 字面量 `node`（吃 PATH，dev 与「系统 node 兜底」都走这条）
///
/// 四条任一命中即可用；**没有第五种魔法**。全都不可用时进程会在 `spawn` 处报
/// 「启动 sidecar 失败（node）」——那正是 T-526 刀 3/4 要接「一键准备」的位置。
pub(super) fn resolve_node() -> String {
    if let Ok(raw) = std::env::var("WISHFUL_CLAW_NODE") {
        if !raw.trim().is_empty() {
            return raw;
        }
    }
    if let Some(runtime) = resolve_data_runtime_node() {
        return runtime.to_string_lossy().to_string();
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("sidecar").join(NODE_EXE_NAME);
            if bundled.is_file() {
                return bundled.to_string_lossy().to_string();
            }
        }
    }
    "node".to_string()
}
