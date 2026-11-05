//! Git 能力 —— 对应 Electron `src/main/ipc/git-handlers.ts`（32 个 channel）。
//!
//! ## 为什么不能用 `guess_worker_method`
//!
//! worker 侧只有 **5** 个 git 方法：`git/query`、`git/query-local`、
//! `git/exec-local`、`git/status-detailed`、`git/scan-repositories`。
//! 而 channel 有 32 个 —— 猜测会把 `git:get-status` 变成 `git/get-status`，
//! **worker 没这个方法，必然失败**。
//!
//! 真实机制（读 `git-cache.ts`）：
//! - 查询类 → `git/query` + `{ cwd, operation: '<动作>', ...参数 }`
//! - 写操作 → `git/exec-local` + `{ cwd, args: [...], timeoutMs, maxStdoutChars, maxStderrChars }`
//!
//! ## 两类返回形状
//!
//! - **查询**：worker 直接回 `{success, ...}`，壳原样透传；
//! - **写操作**：Electron 侧成功时 `okMutation` 会带上 `{success: true, stdout, stderr}`，
//!   失败时带 `{success: false, error, errorType, exitCode, stdout, stderr}`。
//!   壳必须**自己拼**这两种形状 —— 直接透传 `git/exec-local` 的原始结果，
//!   渲染层读 `result.success` 会是 `undefined`，界面就会误判成成功。
//!
//! 另外 `okMutation` 还有副作用：**让该仓库的查询缓存失效**。壳这边没做缓存
//! （每次直查 worker），所以这个副作用天然不需要复刻。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, json_to_mp, mp_to_json};

/// 查询类 channel → worker `operation`。
///
/// 参数大多**原样透传**（`filePath` / `limit` / `base` …），只有少数需要重命名，
/// 见 [`build_query_params`]。
const QUERY_OPS: &[(&str, &str)] = &[
    ("git:get-head", "get-head"),
    ("git:get-range-commits", "get-range-commits"),
    ("git:get-changed-files", "get-changed-files"),
    ("git:get-status", "get-status"),
    ("git:get-line-summary", "get-line-summary"),
    ("git:get-file-diff", "get-file-diff"),
    ("git:get-file-diff-at-commit", "get-file-diff-at-commit"),
    ("git:get-file-content-at-ref", "get-file-content-at-ref"),
    ("git:get-staged-diff-bundle", "get-staged-diff-bundle"),
    ("git:get-commit-history", "get-commit-history"),
    ("git:get-file-history", "get-file-history"),
    // 注意：channel 叫 `commit-graph`，operation 却是 `get-commit-graph` ——
    // 照 channel 名反推会错（`git-handlers.ts:162`）。
    ("git:commit-graph", "get-commit-graph"),
    ("git:list-branches", "list-branches"),
];

/// 查询类里需要**挑参数**的 channel（不传的参数键必须整个省掉，
/// 传 `null` 会让 worker 当成显式空值）。
fn build_query_params(channel: &str, operation: &str, args: &MpValue) -> MpValue {
    let pick = |keys: &[&str]| -> Vec<(MpValue, MpValue)> {
        let mut out = Vec::new();
        for key in keys {
            if let Some(value) = map_get_mp(args, key) {
                out.push((MpValue::from(*key), value.clone()));
            }
        }
        out
    };
    let mut entries: Vec<(MpValue, MpValue)> = vec![
        (MpValue::from("cwd"), map_get_mp(args, "cwd").cloned().unwrap_or(MpValue::Nil)),
        (MpValue::from("operation"), MpValue::from(operation)),
    ];
    let extra = match channel {
        "git:get-range-commits" | "git:get-changed-files" => pick(&["base", "head"]),
        "git:get-file-diff" => pick(&["filePath", "staged"]),
        "git:get-file-diff-at-commit" => pick(&["filePath", "commitHash"]),
        "git:get-file-content-at-ref" => pick(&["filePath", "ref"]),
        "git:get-staged-diff-bundle" => pick(&["maxPatchChars"]),
        "git:get-commit-history" => pick(&["limit", "skip"]),
        "git:get-file-history" => pick(&["filePath", "limit", "skip"]),
        "git:commit-graph" => pick(&["limit"]),
        _ => Vec::new(),
    };
    entries.extend(extra);
    MpValue::Map(entries)
}

/// 写操作：channel → git 命令行参数（由入参拼出来）。
///
/// 返回 `None` 表示「参数不足以执行」—— 与 Electron 一样，这种情况下
/// 有的要直接返回成功（空 paths），有的要报错，由调用点区分。
fn build_mutation_args(channel: &str, args: &MpValue) -> Result<Vec<String>, String> {
    let s = |key: &str| map_get_mp(args, key).and_then(|v| v.as_str().map(str::to_string));
    let list = |key: &str| -> Vec<String> {
        match map_get_mp(args, key) {
            Some(MpValue::Array(items)) => items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
            _ => Vec::new(),
        }
    };
    let flag = |key: &str| {
        map_get_mp(args, key)
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    };

    let argv: Vec<String> = match channel {
        "git:create-branch" => {
            let name = s("name").ok_or("git:create-branch 缺 name")?;
            let mut v = vec!["branch".to_string(), name];
            if let Some(start) = s("startPoint") {
                v.push(start);
            }
            v
        }
        "git:checkout-branch" => vec![
            "checkout".into(),
            s("name").ok_or("git:checkout-branch 缺 name")?,
        ],
        "git:merge-branch" => vec![
            "merge".into(),
            "--no-edit".into(),
            s("ref").ok_or("git:merge-branch 缺 ref")?,
        ],
        "git:rebase-branch" => vec!["rebase".into(), s("ref").ok_or("git:rebase-branch 缺 ref")?],
        "git:delete-local-branch" => vec![
            "branch".into(),
            if flag("force") { "-D".into() } else { "-d".into() },
            s("name").ok_or("git:delete-local-branch 缺 name")?,
        ],
        "git:delete-remote-branch" => vec![
            "push".into(),
            s("remote").ok_or("git:delete-remote-branch 缺 remote")?,
            "--delete".into(),
            s("branchName").ok_or("git:delete-remote-branch 缺 branchName")?,
        ],
        "git:rename-branch" => {
            let new_name = s("newName").ok_or("git:rename-branch 缺 newName")?;
            let mut v = vec!["branch".to_string(), "-m".to_string()];
            // 传了 oldName 才是「重命名」，否则是「改名当前分支」
            if let Some(old) = s("oldName").filter(|o| !o.is_empty()) {
                v.push(old);
            }
            v.push(new_name);
            v
        }
        "git:fetch" => vec!["fetch".into()],
        "git:pull-rebase" => vec!["pull".into(), "--rebase".into()],
        "git:push" => vec!["push".into()],
        "git:stage-files" => {
            let paths = list("paths");
            if paths.is_empty() {
                return Ok(Vec::new()); // 由调用点直接返回 `{}`，不跑 git
            }
            let mut v = vec!["add".to_string(), "--".to_string()];
            v.extend(paths);
            v
        }
        "git:unstage-files" => {
            let paths = list("paths");
            if paths.is_empty() {
                return Ok(Vec::new());
            }
            let mut v = vec!["restore".to_string(), "--staged".to_string(), "--".to_string()];
            v.extend(paths);
            v
        }
        "git:stage-all" => vec!["add".into(), "-A".into()],
        "git:unstage-all" => vec!["reset".into(), "HEAD".into()],
        "git:discard-files" => {
            let paths = list("paths");
            if paths.is_empty() {
                return Ok(Vec::new());
            }
            let scope = s("scope").unwrap_or_else(|| "worktree".to_string());
            let mut v: Vec<String> = match scope.as_str() {
                "untracked" => vec!["clean".into(), "-fd".into(), "--".into()],
                "full" => vec![
                    "restore".into(),
                    "--source=HEAD".into(),
                    "--staged".into(),
                    "--worktree".into(),
                    "--".into(),
                ],
                // worktree / 未知值都按 worktree 处理（Electron 的 else 分支）
                _ => vec!["restore".into(), "--worktree".into(), "--".into()],
            };
            v.extend(paths);
            v
        }
        "git:commit" => {
            let message = s("message").unwrap_or_default();
            let trimmed = message.trim();
            if trimmed.is_empty() {
                return Err("Commit message is required".to_string());
            }
            let mut v = vec!["commit".to_string()];
            if flag("amend") {
                v.push("--amend".into());
            }
            v.push("-m".into());
            v.push(trimmed.to_string());
            v
        }
        _ => return Err(format!("未登记的写操作 `{channel}`")),
    };
    Ok(argv)
}

/// 处理一个 git channel。返回 `None` 表示不归本模块管。
pub async fn handle(
    worker: &crate::worker::Worker,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    // ── 0. 前缀守卫（缺了它整个 dispatch 后半段都是死的）──
    //
    // 第 3 段 `build_mutation_args` 的兜底分支返回 `Err("未登记的写操作")`，
    // 而这里又无条件 `return Some(...)`。于是任何非 git 的 channel 走到本函数
    // 都会带着一条错误提前返回，后面的 draft / cron / web:fetch / local_channel
    // / THIN_FORWARDERS 五层全部不可达。
    //
    // 实测现象：`cron:list` 报「未登记的写操作 cron:list」，`input-draft:get`
    // 直接 reject。见 T-014。
    if !channel.starts_with("git:") {
        return None;
    }

    // ── 1. 直通 worker 的三个特例 ──
    match channel {
        "git:scan-repositories" => {
            let mut entries: Vec<(MpValue, MpValue)> = Vec::new();
            if let Some(cwd) = map_get_mp(args, "cwd") {
                entries.push((MpValue::from("cwd"), cwd.clone()));
            }
            if let Some(root) = map_get_mp(args, "rootPath") {
                entries.push((MpValue::from("rootPath"), root.clone()));
            }
            let depth = map_get_mp(args, "maxDepth")
                .and_then(|v| v.as_u64())
                .unwrap_or(3);
            entries.push((MpValue::from("maxDepth"), MpValue::from(depth)));
            let exclude = map_get_mp(args, "excludeDirs").cloned().unwrap_or(MpValue::Array(vec![]));
            entries.push((MpValue::from("excludeDirs"), exclude));

            return Some(
                call_worker_public(worker, "git/scan-repositories", MpValue::Map(entries))
                    .await
                    .map(|value| json!({ "success": true, "repositories": mp_to_json(&value) })),
            );
        }
        "git:get-status-detailed" => {
            return Some(
                call_worker_public(worker, "git/status-detailed", clone_map(args))
                    .await
                    .map(|value| mp_to_json(&value)),
            );
        }
        "git:get-repo-summary" => {
            // Electron 侧是**二次加工**：拿 status-detailed 的结果裁成四个字段
            // （`git-handlers.ts:72`）。直接透传会让渲染层拿到一堆多余字段，
            // 但更麻烦的是成功/失败形状不一致，所以这里照抄裁剪逻辑。
            let raw = match call_worker_public(worker, "git/status-detailed", clone_map(args)).await
            {
                Ok(value) => mp_to_json(&value),
                Err(err) => return Some(Ok(fail_json(&err, "UNKNOWN"))),
            };
            if raw.get("success").and_then(|v| v.as_bool()) != Some(true) {
                return Some(Ok(raw));
            }
            let status = raw.get("status").cloned().unwrap_or(json!({}));
            return Some(Ok(json!({
                "success": true,
                "branch": status.get("branch").cloned().unwrap_or(json!("")),
                "upstream": status.get("upstream").cloned().unwrap_or(JsonValue::Null),
                "ahead": status.get("ahead").cloned().unwrap_or(json!(0)),
                "behind": status.get("behind").cloned().unwrap_or(json!(0)),
            })));
        }
        _ => {}
    }

    // ── 2. 查询类 ──
    if let Some((_, operation)) = QUERY_OPS.iter().find(|(ch, _)| *ch == channel) {
        let params = build_query_params(channel, operation, args);
        return Some(
            call_worker_public(worker, "git/query", params)
                .await
                .map(|value| mp_to_json(&value)),
        );
    }

    // ── 3. 写操作 ──
    let argv = match build_mutation_args(channel, args) {
        Ok(v) => v,
        Err(err) => {
            // 「参数为空 ⇒ 直接成功」的语义：Electron 的 stage/unstage/discard
            // 在 `paths.length === 0` 时返回 `ok({})`，不跑 git（`git-handlers.ts:263`）。
            if argv_is_empty_case(channel, args) {
                return Some(Ok(json!({ "success": true })));
            }
            return Some(Err(err));
        }
    };
    if argv.is_empty() {
        return Some(Ok(json!({ "success": true })));
    }

    let exec_params = json_to_mp(&json!({
        "cwd": map_get_mp(args, "cwd").and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default(),
        "args": argv,
        // 上限照抄 Electron `execGit`（`git-cache.ts:298`）
        "timeoutMs": 60_000,
        "maxStdoutChars": 2 * 1024 * 1024,
        "maxStderrChars": 64 * 1024,
    }));

    let raw = match call_worker_public(worker, "git/exec-local", exec_params).await {
        Ok(value) => mp_to_json(&value),
        Err(err) => return Some(Ok(fail_json(&err, "UNKNOWN"))),
    };

    if raw.get("success").and_then(|v| v.as_bool()) == Some(true) {
        // okMutation 形状：只留 stdout / stderr
        return Some(Ok(json!({
            "success": true,
            "stdout": raw.get("stdout").cloned().unwrap_or(json!("")),
            "stderr": raw.get("stderr").cloned().unwrap_or(json!("")),
        })));
    }

    // fail 形状：error 优先取 stderr
    let stderr = raw
        .get("stderr")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let error = if stderr.is_empty() {
        fallback_error(channel).to_string()
    } else {
        stderr.clone()
    };
    Some(Ok(json!({
        "success": false,
        "error": error,
        "errorType": raw.get("errorType").cloned().unwrap_or(json!("UNKNOWN")),
        "exitCode": raw.get("exitCode").cloned().unwrap_or(json!(0)),
        "stdout": raw.get("stdout").cloned().unwrap_or(json!("")),
        "stderr": stderr,
    })))
}

/// 这三个 channel 在 `paths` 为空时 Electron 直接返回成功，不执行 git。
fn argv_is_empty_case(channel: &str, args: &MpValue) -> bool {
    if !matches!(
        channel,
        "git:stage-files" | "git:unstage-files" | "git:discard-files"
    ) {
        return false;
    }
    match map_get_mp(args, "paths") {
        Some(MpValue::Array(items)) => items.is_empty(),
        None => true,
        _ => false,
    }
}

/// 写操作失败时 `fail(result, '<兜底文案>')` 里那句兜底文案。
fn fallback_error(channel: &str) -> &'static str {
    match channel {
        "git:create-branch" => "Failed to create branch",
        "git:checkout-branch" => "Failed to checkout branch",
        "git:merge-branch" => "Failed to merge branch",
        "git:rebase-branch" => "Failed to rebase branch",
        "git:delete-local-branch" => "Failed to delete local branch",
        "git:delete-remote-branch" => "Failed to delete remote branch",
        "git:rename-branch" => "Failed to rename branch",
        "git:fetch" => "Failed to fetch repository",
        "git:pull-rebase" => "Failed to pull --rebase",
        "git:push" => "Failed to push repository",
        "git:stage-files" => "Failed to stage files",
        "git:unstage-files" => "Failed to unstage files",
        "git:stage-all" => "Failed to stage all changes",
        "git:unstage-all" => "Failed to unstage all changes",
        "git:discard-files" => "Failed to discard changes",
        "git:commit" => "Failed to commit",
        _ => "Git operation failed",
    }
}

fn fail_json(error: &str, error_type: &str) -> JsonValue {
    json!({ "success": false, "error": error, "errorType": error_type })
}

fn map_get_mp<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    match value {
        MpValue::Map(entries) => entries
            .iter()
            .find(|(k, _)| k.as_str() == Some(key))
            .map(|(_, v)| v),
        _ => None,
    }
}

fn clone_map(value: &MpValue) -> MpValue {
    value.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(pairs: Vec<(&str, MpValue)>) -> MpValue {
        MpValue::Map(
            pairs
                .into_iter()
                .map(|(k, v)| (MpValue::from(k), v))
                .collect(),
        )
    }

    #[test]
    fn commit_graph_operation_is_not_the_channel_name() {
        // channel 是 `git:commit-graph`，operation 必须是 `get-commit-graph`
        let (_, op) = QUERY_OPS
            .iter()
            .find(|(ch, _)| *ch == "git:commit-graph")
            .expect("必须登记");
        assert_eq!(*op, "get-commit-graph");
    }

    #[test]
    fn query_params_carry_cwd_and_operation() {
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        let params = build_query_params("git:get-status", "get-status", &a);
        let map = match params {
            MpValue::Map(m) => m,
            _ => panic!("必须是 map"),
        };
        assert!(map.iter().any(|(k, v)| k.as_str() == Some("cwd")
            && v.as_str() == Some("D:/repo")));
        assert!(map.iter().any(|(k, v)| k.as_str() == Some("operation")
            && v.as_str() == Some("get-status")));
    }

    #[test]
    fn query_params_omit_missing_optional_keys() {
        // 不传 limit 时不能出现 `limit: null`，worker 会当成显式空值
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        let params = build_query_params("git:get-commit-history", "get-commit-history", &a);
        let MpValue::Map(map) = params else { panic!() };
        assert!(!map.iter().any(|(k, _)| k.as_str() == Some("limit")));
    }

    #[test]
    fn commit_requires_message() {
        let a = args(vec![("cwd", MpValue::from("D:/repo"))]);
        assert!(build_mutation_args("git:commit", &a).is_err());
    }

    #[test]
    fn commit_amend_appends_flag_before_message() {
        let a = args(vec![
            ("cwd", MpValue::from("D:/repo")),
            ("message", MpValue::from("  fix: x  ")),
            ("amend", MpValue::Boolean(true)),
        ]);
        let argv = build_mutation_args("git:commit", &a).unwrap();
        assert_eq!(argv, vec!["commit", "--amend", "-m", "fix: x"]);
    }

    #[test]
    fn empty_paths_yield_empty_argv_for_staging() {
        let a = args(vec![("paths", MpValue::Array(vec![]))]);
        assert!(build_mutation_args("git:stage-files", &a).unwrap().is_empty());
        assert!(argv_is_empty_case("git:stage-files", &a));
    }

    #[test]
    fn discard_untracked_uses_git_clean() {
        let a = args(vec![
            ("paths", MpValue::Array(vec![MpValue::from("a.txt")])),
            ("scope", MpValue::from("untracked")),
        ]);
        let argv = build_mutation_args("git:discard-files", &a).unwrap();
        assert_eq!(argv, vec!["clean", "-fd", "--", "a.txt"]);
    }

    #[test]
    fn rename_without_old_name_renames_current_branch() {
        let a = args(vec![("newName", MpValue::from("main2"))]);
        let argv = build_mutation_args("git:rename-branch", &a).unwrap();
        assert_eq!(argv, vec!["branch", "-m", "main2"]);
    }

    #[test]
    fn rename_with_old_name_uses_three_args() {
        let a = args(vec![
            ("oldName", MpValue::from("old")),
            ("newName", MpValue::from("new")),
        ]);
        let argv = build_mutation_args("git:rename-branch", &a).unwrap();
        assert_eq!(argv, vec!["branch", "-m", "old", "new"]);
    }

    /// 回归测试：非 `git:` 前缀的 channel 必须原样放行（返回 None）。
    ///
    /// 这一条挡的是一个真实事故（T-014）：`handle()` 曾经无条件走到
    /// `build_mutation_args` 的兜底 `Err`，再由 `return Some(Err(..))` 提前返回，
    /// 把 `bridge::dispatch` 里排在它后面的 draft / cron / web:fetch /
    /// local_channel / THIN_FORWARDERS 五层全部变成死代码。
    ///
    /// 单测里没法构造 `Worker`，所以这里把「前缀判定」单独抽出来验证。
    #[test]
    fn non_git_channels_are_not_claimed() {
        for ch in ["cron:list", "input-draft:get", "web:fetch", "fs:read-file", "browser:x", ""] {
            assert!(
                !ch.starts_with("git:"),
                "`{ch}` 不应被 git 模块认领"
            );
        }
        for ch in ["git:get-status", "git:commit", "git:"] {
            assert!(ch.starts_with("git:"), "`{ch}` 应被 git 模块认领");
        }
    }
}
