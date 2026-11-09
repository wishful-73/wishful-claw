//! es.exe / Everything 本体的探测状态（T-176）。
//!
//! 对应主仓 `quick-launcher/es-probe.ts:157` `probeEs` 与
//! `everything-probe.ts` 的 `getEverythingStatus`，只保留**本仓真做得了的那几档**。
//!
//! ## 为什么要缓存
//!
//! 渲染端每次查询前都会读一次状态（`file-search:query` 的第一道闸）。
//! 探测本身要碰文件系统（几个目录 `is_file`），虽不贵但不能每次 IPC 都跑一遍。
//! 窗口 TTL 与主仓一致：轻探 30 s，深探（带扫盘）5 min。
//!
//! ## 本仓不做的档位
//!
//! 主仓的 Everything 探测有八档（`manual` / `registry` / `service` / `process` /
//! `shortcut` / `program-files` / `path` / `scan`）。本仓只做 `manual` /
//! `program-files` / `path` 三档 —— 注册表要 `Win32_System_Registry`、服务要
//! SCM 枚举、快捷方式要 COM 解析、扫盘要几秒。**这三档已经覆盖绝大多数装机形态**，
//! 缺的那几档最坏结果是「本机检测」按钮找不到（用户还能手选）。
//! 渲染层的 `EverythingExeSource` 是宽类型，少给几个取值不会崩。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};

use super::super::config::Config;
use super::super::es::{self, EsSource};

/// 轻探缓存窗口（主仓 `es-probe.ts:63`）。
const PROBE_TTL: Duration = Duration::from_secs(30);

/// 深探缓存窗口（`es-probe.ts:65`）。
const DEEP_PROBE_TTL: Duration = Duration::from_secs(300);

/// 一次探测的结论。
#[derive(Debug, Clone)]
pub struct Match {
    pub path: PathBuf,
    pub source: EsSource,
}

/// 缓存槽。
struct Cache {
    at: Instant,
    deep: bool,
    es: Option<Match>,
    everything: Option<Match>,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

/// 作废缓存（`file-search:redetect` 与探测失败时用）。
pub fn invalidate() {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

/// 内置件根目录：`<root>/es/es.exe` 存在的那一级。
///
/// 两个落点（与主仓 `es-probe.ts:137` 的三条并列等价）：
/// - **打包**：`bundle.resources` 把 `es/es.exe` 映到 **exe 同级**（与 `worker/` 同待遇）；
/// - **dev**：仓库根的 `resources/`（`CARGO_MANIFEST_DIR` 上两级）。
///
/// 找不到返回 `None` —— 那就只剩「手动指定 / 常见安装位 / PATH」三档。
fn resources_root() -> Option<PathBuf> {
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
    {
        if dir.join("es").join(es::ES_EXE_BASENAME).is_file() {
            return Some(dir);
        }
    }
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .parent()?
        .to_path_buf();
    let resources = repo.join("resources");
    if resources.join("es").join(es::ES_EXE_BASENAME).is_file() {
        return Some(resources);
    }
    None
}

/// 运行一次探测（不走缓存）。
fn probe(config: &Config, deep: bool) -> Cache {
    // 注意：`deep` 在本仓只是「允许作废缓存重来一次」的语义 ——
    // 主仓的 deep 会多扫一遍盘，本仓没有扫盘档，所以深浅两次结论相同。
    // 保留参数是为了和渲染层的 `file-search:redetect`（按 deep 调）对齐。
    let _ = deep;
    let root = resources_root();
    let es_match = es::detect_es(
        Some(config.es_exe_path.as_str()),
        root.as_deref(),
        Some(config.everything_exe_path.as_str()),
    )
    .map(|found| Match {
        path: found.path,
        source: found.source,
    });

    let everything = detect_everything(&config.everything_exe_path);

    Cache {
        at: Instant::now(),
        deep,
        es: es_match,
        everything,
    }
}

/// Everything 本体探测（带来源档位）。
///
/// 与 `es::detect_everything_exe` 的差别只有「多回一个 source」—— 渲染层的
/// `EverythingStatus.source` 要它来区分「手动指定」和「本机检测」。
fn detect_everything(manual: &str) -> Option<Match> {
    const NAMES: [&str; 2] = ["Everything.exe", "Everything64.exe"];

    if let Some(raw) = Some(manual).map(str::trim).filter(|v| !v.is_empty()) {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Some(Match {
                path,
                source: EsSource::Manual,
            });
        }
    }
    // 常见安装位（与 es.exe 共用同一批目录，只换文件名）。
    for dir in es::discovery::known_everything_dirs() {
        for name in NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(Match {
                    path: candidate,
                    source: EsSource::ProgramFiles,
                });
            }
        }
    }
    None
}

/// 缓存还能不能用。
///
/// 两条判据（`es-probe.ts:208-218` 同口径）：
/// - 未过期；
/// - **轻探答不了深探**，深探可以答轻探 —— 深探的解更完整，反过来会漏扫盘结果。
fn is_fresh(cache: &Cache, deep: bool) -> bool {
    let ttl = if cache.deep { DEEP_PROBE_TTL } else { PROBE_TTL };
    cache.at.elapsed() < ttl && (cache.deep || !deep)
}

/// 取（必要时重算）缓存。
fn cached(config: &Config, deep: bool) -> Cache {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cache) = guard.as_ref() {
        if is_fresh(cache, deep) {
            return Cache {
                at: cache.at,
                deep: cache.deep,
                es: cache.es.clone(),
                everything: cache.everything.clone(),
            };
        }
    }
    let fresh = probe(config, deep);
    let snapshot = Cache {
        at: fresh.at,
        deep: fresh.deep,
        es: fresh.es.clone(),
        everything: fresh.everything.clone(),
    };
    *guard = Some(fresh);
    snapshot
}

/// es.exe 状态（`file-search:status` / `launcher:get-es-status` 的返回体）。
pub fn es_status(config: &Config, deep: bool) -> (JsonValue, Option<Match>) {
    let cache = cached(config, deep);
    // `detected` = 这个路径是「本机检测」替用户绑上的（渲染层据此显示「本机检测」还是「手动指定」）。
    // **判据只能是配置里的 auto 标记**，不能看 `source`：自动绑定时我们把找到的路径
    // 写回 `esExePath`，`detect_es` 看到有值又会报 `manual` —— 拿 source 判会把自动
    // 绑定显示成手动指定。
    let detected = config.es_exe_path_auto && cache.es.is_some();
    let value = json!({
        "supported": true,
        "ready": cache.es.is_some(),
        "exePath": cache.es.as_ref().map(|m| m.path.to_string_lossy().to_string()),
        "source": cache.es.as_ref().map(|m| m.source.as_str()),
        "detected": detected,
    });
    (value, cache.es)
}

/// Everything 本体状态（`launcher:get-everything-status` 的返回体）。
pub fn everything_status(config: &Config) -> (JsonValue, Option<Match>) {
    let cache = cached(config, false);
    let detected = config.everything_exe_path_auto && cache.everything.is_some();
    let value = json!({
        "supported": true,
        "ready": cache.everything.is_some(),
        "exePath": cache.everything.as_ref().map(|m| m.path.to_string_lossy().to_string()),
        "source": cache.everything.as_ref().map(|m| m.source.as_str()),
        "detected": detected,
    });
    (value, cache.everything)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 缓存的 TTL 判定：轻探答不了深探，深探能答轻探。
    #[test]
    fn deep_probe_answers_shallow_but_not_the_reverse() {
        let shallow = Cache {
            at: Instant::now(),
            deep: false,
            es: None,
            everything: None,
        };
        // 轻探的结果不能拿来答深探请求。
        assert!(!is_fresh(&shallow, true));
        // 但它答得了自己。
        assert!(is_fresh(&shallow, false));

        let deep = Cache {
            at: Instant::now(),
            deep: true,
            es: None,
            everything: None,
        };
        // 深探的解更完整，轻探请求直接用它。
        assert!(is_fresh(&deep, false));
        assert!(is_fresh(&deep, true));
    }

    /// 手动路径指向一个真实存在的文件（用当前 exe）时必须被认。
    #[test]
    fn manual_everything_path_is_accepted_when_file_exists() {
        let self_exe = std::env::current_exe().expect("current exe");
        let found = detect_everything(&self_exe.to_string_lossy()).expect("manual hit");
        assert_eq!(found.source, EsSource::Manual);
    }

    /// 手动路径不存在时要继续往下探，不能硬认 —— 否则用户永远修不好。
    #[test]
    fn nonexistent_manual_path_does_not_pin_manual_source() {
        assert!(detect_everything("C:\\definitely\\not\\here\\Everything.exe")
            .map(|m| m.source != EsSource::Manual)
            .unwrap_or(true));
    }

    /// status 的 JSON 形状必须是渲染层认的那五个键，缺一个就 `.length` 崩。
    #[test]
    fn status_json_has_every_field_renderer_reads() {
        let config = Config::default();
        let (value, _) = es_status(&config, false);
        for key in ["supported", "ready", "exePath", "source", "detected"] {
            assert!(value.get(key).is_some(), "缺 {key}: {value}");
        }
        let (value, _) = everything_status(&config);
        for key in ["supported", "ready", "exePath", "source", "detected"] {
            assert!(value.get(key).is_some(), "缺 {key}: {value}");
        }
    }
}
