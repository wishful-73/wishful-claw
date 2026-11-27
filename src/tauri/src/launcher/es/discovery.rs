//! es.exe / Everything 本体探测（旧实现 `es-search/discovery.ts` + `lib/everything-search.ts`）。
//!
//! 比 Everything 本体少几档 —— es.exe 是**单文件**，没有安装程序
//! （无卸载键 / `InstallLocation`）、不当服务跑、也不会成为快捷方式的目标。

use std::path::{Path, PathBuf};

use super::ES_EXE_BASENAME;

// ─────────────────────────── 探测（discovery.ts + everything-search.ts） ───────────────────────────

/// es.exe 的探测档位，从高到低（`types.ts:33`）。
///
/// 比 Everything 本体少几档 —— es.exe 是**单文件**，没有安装程序
/// （无卸载键 / `InstallLocation`）、不当服务跑、也不会成为快捷方式的目标。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EsSource {
    /// 用户在设置里手选。
    Manual,
    /// 随安装包分发的 `resources/es/es.exe`。
    Builtin,
    /// 与 Everything 本体同目录（最常见的手工解压位）。
    Alongside,
    /// 常见安装位。
    ProgramFiles,
    /// `PATH`。
    Path,
}

impl EsSource {
    pub fn as_str(self) -> &'static str {
        match self {
            EsSource::Manual => "manual",
            EsSource::Builtin => "builtin",
            EsSource::Alongside => "alongside",
            EsSource::ProgramFiles => "program-files",
            EsSource::Path => "path",
        }
    }

    /// 给渲染层看的中文说明（`main.tsx` 的 status 面板直接用）。
    ///
    /// 本仓目前只在单测里用（真实界面读的是 `source` 这个英文码，再由渲染层的
    /// `ES_SOURCE_LABEL` 映射中文）—— 留着是因为文案口径属于这一层，
    /// 渲染层哪天要壳侧直接给中文，这里不用重写一遍。
    #[allow(dead_code)]
    fn label(self) -> &'static str {
        match self {
            EsSource::Manual => "手动指定",
            EsSource::Builtin => "程序内置",
            EsSource::Alongside => "Everything 同目录",
            EsSource::ProgramFiles => "常见安装位",
            EsSource::Path => "PATH",
        }
    }
}

/// 找到的 es.exe。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EsMatch {
    pub path: PathBuf,
    pub source: EsSource,
}

/// 内置件路径：`<resources>/es/es.exe`（`discovery.ts:20`）。
///
/// `resources_root` 由调用方注入 —— dev 下是仓库根的 `resources/`，打包后是
/// exe 同级的 `resources/`。本函数不碰文件系统。
pub fn builtin_es_path(resources_root: &Path) -> PathBuf {
    resources_root.join("es").join(ES_EXE_BASENAME)
}

/// Everything 本体的常见安装位（`everything-search.ts:getKnownInstallCandidates` 的等价物）。
///
/// 只列**能推出 es.exe 所在目录**的那几个。旧实现那份还含 winget / scoop / chocolatey，
/// 这里一并收 —— 维护一份清单比每次现查注册表便宜，且这些位置是稳定的。
pub fn known_everything_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for base in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Ok(root) = std::env::var(base) {
            if root.trim().is_empty() {
                continue;
            }
            dirs.push(Path::new(&root).join("Everything"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        // winget / scoop 的 shim 目录旁边通常就是真身。
        dirs.push(Path::new(&local).join("Microsoft").join("WinGet").join("Packages").join("Everything"));
        dirs.push(Path::new(&local).join("Programs").join("Everything"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        dirs.push(Path::new(&profile).join("scoop").join("apps").join("everything").join("current"));
    }
    dirs
}

/// 在 `PATH` 里找（`discovery.ts:89` 的 `where es.exe` 等价物）。
fn search_path_env() -> Vec<PathBuf> {
    let Ok(path) = std::env::var("PATH") else {
        return Vec::new();
    };
    path.split(';')
        .filter(|entry| !entry.trim().is_empty())
        .map(|entry| Path::new(entry.trim()).join(ES_EXE_BASENAME))
        .filter(|candidate| candidate.is_file())
        .collect()
}

/// 按 [`EsSource`] 优先级挑第一个**实际存在**的候选（`discovery.ts:103`）。
///
/// `manual` 从配置里来；`builtin` 从 `resources_root` 推；其余按目录清单。
/// 都找不到返回 `None`，调用方据此报 `not-installed`。
pub fn detect_es(
    manual_path: Option<&str>,
    resources_root: Option<&Path>,
    everything_exe: Option<&str>,
) -> Option<EsMatch> {
    // 1. 手动指定：唯一一个「说了就认」的档位（哪怕文件不在，也要让用户看到他的设置被尊重）。
    if let Some(raw) = manual_path.map(str::trim).filter(|v| !v.is_empty()) {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Some(EsMatch {
                path,
                source: EsSource::Manual,
            });
        }
    }

    // 2. 内置件：打进包里最省事，也免掉「装完 Everything 还要再装命令行版」这道坑。
    if let Some(root) = resources_root {
        let candidate = builtin_es_path(root);
        if candidate.is_file() {
            return Some(EsMatch {
                path: candidate,
                source: EsSource::Builtin,
            });
        }
    }

    // 3. 与 Everything 本体同目录。
    if let Some(raw) = everything_exe.map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(parent) = Path::new(raw).parent() {
            let candidate = parent.join(ES_EXE_BASENAME);
            if candidate.is_file() {
                return Some(EsMatch {
                    path: candidate,
                    source: EsSource::Alongside,
                });
            }
        }
    }

    // 4. 常见安装位。
    for dir in known_everything_dirs() {
        let candidate = dir.join(ES_EXE_BASENAME);
        if candidate.is_file() {
            return Some(EsMatch {
                path: candidate,
                source: EsSource::ProgramFiles,
            });
        }
    }

    // 5. PATH。
    if let Some(first) = search_path_env().into_iter().next() {
        return Some(EsMatch {
            path: first,
            source: EsSource::Path,
        });
    }

    None
}

/// Everything 本体的候选路径（用于「已装但 es.exe 找不到」这一档的判定）。
///
/// 与 [`detect_es`] 共用同一批目录，只把文件名换成 `Everything.exe` / `Everything64.exe`
/// （`everything-search.ts:EVERYTHING_EXE_BASENAMES`）。
///
/// 现在**只有单测在用**：`file_search::probe::detect_everything` 走的是同一批目录，
/// 但要额外回一个 `EsSource`（渲染层的 `source` 字段），所以那边自己实现了一份。
/// 保留本函数是因为它是「不带来源」的纯净版本，测探测优先级时比带 source 的好断言。
#[allow(dead_code)]
pub fn detect_everything_exe(manual_path: Option<&str>) -> Option<PathBuf> {
    const NAMES: [&str; 2] = ["Everything.exe", "Everything64.exe"];
    if let Some(raw) = manual_path.map(str::trim).filter(|v| !v.is_empty()) {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return Some(path);
        }
    }
    for dir in known_everything_dirs() {
        for name in NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── 探测 ──

    #[test]
    fn builtin_path_is_resources_es_es_exe() {
        let path = builtin_es_path(Path::new("C:\\app\\resources"));
        assert_eq!(path, PathBuf::from("C:\\app\\resources\\es\\es.exe"));
    }

    #[test]
    fn manual_path_wins_when_file_exists() {
        // 用当前 exe 自己当「存在的文件」，避免依赖测试机装了 es.exe。
        let self_exe = std::env::current_exe().expect("current exe");
        let found = detect_es(Some(&self_exe.to_string_lossy()), None, None).expect("manual hit");
        assert_eq!(found.source, EsSource::Manual);
    }

    #[test]
    fn manual_path_that_does_not_exist_is_skipped() {
        // 手选路径不存在时不能硬认 —— 否则用户永远修不好（配置里那条永远"命中"）。
        let found = detect_es(Some("C:\\definitely\\not\\here\\es.exe"), None, None);
        assert!(found.is_none() || found.unwrap().source != EsSource::Manual);
    }

    #[test]
    fn nothing_found_means_no_match() {
        // 本机可能真的装着 es.exe（PATH / 常见安装位），所以不能断言 `is_none()`。
        // 能断言的是：给了不存在的 resources 根、且没有手动路径时，
        // 绝不会返回 Builtin/Manual 这两档 —— 这两档才代表「我们自己的来源命中」。
        match detect_es(None, Some(Path::new("C:\\definitely\\not\\here")), None) {
            None => {}
            Some(found) => assert!(
                !matches!(found.source, EsSource::Builtin | EsSource::Manual),
                "不该在空 resources 根下报内置件，got {:?}",
                found.source
            ),
        }
    }

    #[test]
    fn source_labels_are_distinct() {
        let all = [
            EsSource::Manual,
            EsSource::Builtin,
            EsSource::Alongside,
            EsSource::ProgramFiles,
            EsSource::Path,
        ];
        let mut labels: Vec<&str> = all.iter().map(|s| s.label()).collect();
        labels.sort();
        labels.dedup();
        assert_eq!(labels.len(), all.len());
    }
}
