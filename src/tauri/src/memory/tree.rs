//! 进程树枚举与角色分类（T-239）。
//!
//! ## 为什么按树而不是按名字
//!
//! 机器上可能同时开着 Electron 版和 Tauri 版，只按 `msedgewebview2` 抓会把别人的
//! webview 算进来（实测踩过：一次遍历混进了 esbuild / powershell / node，
//! 合计虚报 3.9 GB）。
//!
//! ## WebView2 的浏览器进程不能叫 `main`
//!
//! `main` 已经被「壳自己」占用。两者混在一起，内存面板会把 WebView2 的浏览器
//! 进程（实测 30~60 MB）算进「主进程」，而壳自己只有 54 MB —— 排查时看到
//! 「主进程 100 MB」会以为壳在漏（T-020）。
//!
//! ## 读不到时记警告，不静默给 0
//!
//! 0 会让总量偏低而没人发现 —— 这正是早期采样时机错位时踩的坑。
//! 记一条警告，让数字缺失可见。

use std::collections::HashMap;

use sysinfo::{Pid, System};

use super::counters::read_memory_counters;

/// 一行进程读数。字段名刻意与 `MemoryProcessRow` 对齐（camelCase），
/// 这样 `diagnostics:memory` 直接把 JSON 丢给前端就成立。
#[derive(Debug, Clone)]
pub struct ProcessRow {
    pub kind: &'static str,
    /// 原始可读类型（`msedgewebview2 --type=renderer` / `wishful-work` …）。
    /// 排查时比分类值有用：能一眼看出这 234 MB 是渲染还是 GPU。
    pub electron_type: String,
    pub pid: u32,
    pub working_set_bytes: u64,
    pub peak_working_set_bytes: u64,
}

/// 把一个进程名 + 命令行映射成 Electron 那套分类。
///
/// WebView2 的进程名统一是 `msedgewebview2.exe`，靠命令行里的 `--type=` 区分角色 ——
/// 这正是实测得出「renderer 234 MB / gpu 152 MB / browser 145 MB」的方法，
/// 直接对齐，免得两套壳的分类口径打架。
pub(super) fn classify(name: &str, cmdline: &[String]) -> &'static str {
    let lower = name.to_ascii_lowercase();

    if lower.starts_with("msedgewebview2") {
        let joined = cmdline.join(" ").to_ascii_lowercase();
        if joined.contains("--type=renderer") {
            return "renderer";
        }
        if joined.contains("--type=gpu-process") {
            return "gpu";
        }
        if joined.contains("--type=utility") || joined.contains("--type=crashpad-handler") {
            return "utility";
        }
        // 没有 --type 的是浏览器主进程（WebView2 的浏览器进程，不是我们的壳）。
        //
        // ⚠️ 别返回 "main"：`main` 这个类别已经被「壳自己」占用了。两者混在一起，
        // 内存面板会把 WebView2 的浏览器进程（实测 30~60 MB）算进「主进程」，
        // 而壳自己只有 54 MB —— 排查时看到「主进程 100 MB」会以为壳在漏。
        return "browser";
    }

    // worker 由调用方单独填，这里落进 other 只为不让它消失。
    //
    // ⚠️ **必须排在壳前面**：`wishful-work-worker` 以 `wishful-work` 开头，先判壳
    // 就会被 `starts_with` 吞掉，worker 的 60~390 MB 直接算进「主进程」—— 内存面板
    // 和泄漏判据一起歪，而且歪得看不出来。T-252 改名时踩的就是这一条。
    if lower.starts_with(crate::brand::WORKER_EXE_NAME) {
        return "other";
    }
    // 壳自己
    if lower.starts_with(crate::brand::EXE_NAME) {
        return "main";
    }

    "other"
}

/// 以 `root` 为根枚举整棵进程树的工作集。
///
/// **为什么按树而不是按名字**：机器上可能同时开着 Electron 版和 Tauri 版，
/// 只按 `msedgewebview2` 抓会把别人的 webview 算进来（实测踩过：一次遍历混进了
/// esbuild / powershell / node，合计虚报 3.9 GB）。
pub(super) fn collect_tree(sys: &System, root: Pid) -> (Vec<ProcessRow>, Vec<String>) {
    let mut warnings = Vec::new();

    // parent → children 一次建好，避免每个进程都全表扫
    let mut children_of: HashMap<Pid, Vec<Pid>> = HashMap::new();
    for (pid, proc_) in sys.processes() {
        if let Some(parent) = proc_.parent() {
            children_of.entry(parent).or_default().push(*pid);
        }
    }

    let mut rows = Vec::new();
    let mut stack = vec![root];
    let mut seen = std::collections::HashSet::new();

    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(proc_) = sys.process(pid) {
            let name = proc_.name().to_string_lossy().to_string();
            let cmdline: Vec<String> = proc_
                .cmd()
                .iter()
                .map(|s| s.to_string_lossy().to_string())
                .collect();
            let kind = classify(&name, &cmdline);
            let (working_set, peak) = match read_memory_counters(pid.as_u32()) {
                Some(pair) => pair,
                None => {
                    // 读不到时**不静默给 0**：0 会让总量偏低而没人发现（这正是
                    // 早期采样时机错位时踩的坑 —— 当时误以为是权限问题）。
                    // 记一条警告，让数字缺失可见。
                    warnings.push(format!(
                        "读不到 pid {} ({}) 的工作集，该进程未计入总量",
                        pid.as_u32(),
                        name
                    ));
                    (proc_.memory(), 0)
                }
            };
            let type_label = if kind == "other" {
                name.clone()
            } else if name.to_ascii_lowercase().starts_with("msedgewebview2") {
                // 把 --type 提出来，让「这 234 MB 是谁」一眼可读
                let joined = cmdline.join(" ");
                match joined
                    .split("--type=")
                    .nth(1)
                    .and_then(|rest| rest.split_whitespace().next())
                {
                    Some(t) => format!("msedgewebview2:{t}"),
                    None => "msedgewebview2:browser".to_string(),
                }
            } else {
                name.clone()
            };

            rows.push(ProcessRow {
                kind,
                electron_type: type_label,
                pid: pid.as_u32(),
                // 自己读，不用 proc_.memory()：理由见 read_working_set 的注释。
                working_set_bytes: working_set,
                peak_working_set_bytes: peak,
            });
        }
        if let Some(kids) = children_of.get(&pid) {
            for kid in kids {
                stack.push(*kid);
            }
        }
    }

    if rows.len() <= 1 {
        // 只有自己 —— 说明 webview 还没起，或权限不足看不到子进程
        warnings.push("进程树只看到壳自己，webview 可能尚未创建".to_string());
    }

    (rows, warnings)
}
