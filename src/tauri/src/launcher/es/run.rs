//! 执行层：起子进程、读结果、清理临时文件（旧实现 `file-search.ts` 的进程层）。
//!
//! 与旧实现的唯一差别是等待方式（见 [`run_with_timeout`]），口径一致。

use std::path::Path;
use std::process::Command;

use serde_json::{json, Value as JsonValue};

use super::parse::{classify_failure, parse_es_json, parse_result_count, EsFailure, FileHit};
use super::ES_PROCESS_TIMEOUT_MS;

// ─────────────────────────── 执行 ───────────────────────────

/// 一次取数的结果（对齐 `file-search-shared.ts:56` 的 `EsSearchResult`）。
pub struct QueryOutcome {
    pub hits: Vec<FileHit>,
    pub failure: Option<EsFailure>,
    pub error: Option<String>,
}

impl QueryOutcome {
    pub fn to_json(&self) -> JsonValue {
        let mut value = json!({
            "ok": self.failure.is_none(),
            "hits": self.hits.iter().map(FileHit::to_json).collect::<Vec<_>>(),
        });
        if let Some(failure) = self.failure {
            if let Some(object) = value.as_object_mut() {
                object.insert("failure".into(), json!(failure.as_str()));
            }
        }
        if let Some(error) = &self.error {
            if let Some(object) = value.as_object_mut() {
                object.insert("error".into(), json!(error));
            }
        }
        value
    }
}

/// 进程内自增序号：给导出文件取名，保证同一进程的并发查询不撞名。
fn next_seq() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

/// 打一次 `es.exe -export-json`（`file-search.ts:67` 的 `runEsQueryProcess` 等价物）。
///
/// 输出文件落在 `temp_dir` 下，读完即删 —— 不留垃圾在用户磁盘上。
pub fn run_query(es_exe: &Path, args: &[String], temp_dir: &Path) -> QueryOutcome {
    let out_file = temp_dir.join(format!("es-{}-{}.json", std::process::id(), next_seq()));
    let mut full_args = args.to_vec();

    // 调用方拼的参数里第二个就是输出文件（`build_query_args` 的固定形状）。
    // 这里替换成**本次**的唯一文件名：渲染层虽然串行发查询，但总数查询与列表查询
    // 是两条独立进程，同名文件会互相覆盖，表现为「列表偶尔空、总数偶尔错位」。
    if full_args.len() > 1 {
        full_args[1] = out_file.to_string_lossy().to_string();
    }

    let (code, stderr, _stdout) = match run_with_timeout(es_exe, &full_args) {
        Ok(value) => value,
        Err(error) => {
            return QueryOutcome {
                hits: Vec::new(),
                failure: Some(EsFailure::SpawnFailed),
                error: Some(error),
            }
        }
    };

    if let Some(failure) = classify_failure(code, &stderr) {
        // 失败时 es.exe 仍会创建空输出文件（`parse.ts:6`），一并清掉。
        let _ = std::fs::remove_file(&out_file);
        return QueryOutcome {
            hits: Vec::new(),
            failure: Some(failure),
            error: if stderr.trim().is_empty() {
                None
            } else {
                Some(stderr.trim().to_string())
            },
        };
    }

    let raw = std::fs::read_to_string(&out_file).unwrap_or_default();
    let _ = std::fs::remove_file(&out_file);

    match parse_es_json(&raw) {
        Ok(hits) => QueryOutcome {
            hits,
            failure: None,
            error: None,
        },
        Err(error) => QueryOutcome {
            hits: Vec::new(),
            failure: Some(EsFailure::BadOutput),
            error: Some(error),
        },
    }
}

/// 打一次 `-get-result-count`（`file-search.ts:runEsCountProcess` 等价物）。
///
/// 失败**不抛**：总数是锦上添花，读不到返回 `None`，界面就不显示「共 N 条」。
pub fn run_count(es_exe: &Path, args: &[String]) -> Option<u64> {
    let output = run_with_timeout(es_exe, args).ok()?;
    if output.0 != Some(0) {
        return None;
    }
    // 计数走 stdout（不是文件），`run_with_timeout` 把 stdout 一并带回来了。
    parse_result_count(&output.2)
}

/// 跑一次子进程，带超时。返回 `(退出码, stderr, stdout)`。
///
/// `code == None` = 进程压根没起来（`Command::spawn` 失败）。
///
/// **超时用轮询而不是 `wait_timeout`**：不为一个开关引一个 crate。100 ms 粒度对
/// 4 秒的窗口足够，且 es.exe 正常在 200 ms 内返回，轮询几乎不会真转起来。
fn run_with_timeout(
    exe: &Path,
    args: &[String],
) -> Result<(Option<i32>, String, String), String> {
    use std::io::Read;
    use std::time::{Duration, Instant};

    let mut child = Command::new(exe)
        .args(args)
        // es.exe 在控制台窗口里会闪一下；`CREATE_NO_WINDOW` 消掉。
        .creation_flags(0x0800_0000)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn es.exe failed: {e}"))?;

    let deadline = Instant::now() + Duration::from_millis(ES_PROCESS_TIMEOUT_MS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = String::new();
                let mut stderr = String::new();
                if let Some(pipe) = child.stdout.as_mut() {
                    let _ = pipe.read_to_string(&mut stdout);
                }
                if let Some(pipe) = child.stderr.as_mut() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                return Ok((status.code(), stderr, stdout));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "es.exe 超时（{} ms）未退出",
                        ES_PROCESS_TIMEOUT_MS
                    ));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(error) => return Err(format!("wait es.exe failed: {error}")),
        }
    }
}

/// Windows 的 `CREATE_NO_WINDOW`（`std::os::windows::process::CommandExt` 的扩展）。
#[cfg(windows)]
trait CreationFlags {
    fn creation_flags(&mut self, flags: u32) -> &mut Self;
}

#[cfg(windows)]
impl CreationFlags for Command {
    fn creation_flags(&mut self, flags: u32) -> &mut Self {
        std::os::windows::process::CommandExt::creation_flags(self, flags)
    }
}
