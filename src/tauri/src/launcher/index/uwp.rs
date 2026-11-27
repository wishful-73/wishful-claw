//! Windows 内置应用（UWP / 打包应用）枚举（T-358）。
//!
//! ## 为什么要它
//!
//! 索引的三个来源全靠 `.lnk`（开始菜单 / 桌面 / 自定义），而**便签、计算器、照片**这类
//! Windows 自带应用根本没有开始菜单 `.lnk` —— 只活在 `shell:AppsFolder` 这个虚拟命名空间里。
//! T-175 当时判「不做」，理由是「UWP 几乎都有 `.lnk` 代理」；对便签不成立，所以现在补。
//!
//! ## 为什么落文件而不是读管道
//!
//! 旧实现（Electron）为这件事栽过两轮，根因都在**读管道**：PowerShell 的输出编码是 GBK，
//! 按 UTF-16LE 解出来全是乱码 ⇒ 解析 0 条（`docs/archive/main-repo/plans/iter-17/plan.md` §8
//! 「便签搜不到的最终根因」）。这里让脚本把字节**直接写进文件**（`UTF8Encoding($false)`，
//! 无 BOM），Rust 侧读字节，绕开控制台代码页这一层。
//!
//! ## 另外两条旧实现教训
//!
//! 1. `GetDetailsOf($item, 2)` 在部分机器上返回空（同 §8「便签搜不到」）—— 脚本里按
//!    `Path → 第 2 列 → 第 0 列` 三级兜底。
//! 2. 旧实现旧版会把**空结果也写进缓存且 24h 不过期**，用户得手删文件才能恢复。
//!    这里 [`store`] 明确拒绝空列表。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 缓存文件名（放数据目录根下，与旧实现 `uwp-apps.json` 同名同位置）。
pub const CACHE_FILE: &str = "uwp-apps.json";

/// 缓存格式版本。解析形状变了就加一，老缓存直接作废重扫。
const CACHE_VERSION: u32 = 1;

/// 缓存有效期 24 小时（与旧实现同口径）：应用装/卸不需要秒级可见。
const TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// `shell:AppsFolder` 的固定前缀。
const APPS_FOLDER: &str = "shell:AppsFolder\\";

/// 一条 UWP 应用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UwpApp {
    /// 显示名（本地化后的，`便签` 而不是 `Microsoft.MicrosoftStickyNotes`）。
    pub name: String,
    /// 启动用的完整目标：`shell:AppsFolder\<AUMID>` 或 `.exe` 路径。
    pub path: String,
}

/// 缓存文件路径。
pub fn cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join(CACHE_FILE)
}

/// 取 UWP 应用：缓存新鲜就用缓存，否则重扫一次。
///
/// 枚举失败（机器上没有 PowerShell、脚本被策略拦）＝ 空列表，**不写缓存**，
/// 下一次调用还会重试 —— 与「扫到了但确实是 0 条」在行为上一致，但不会把
/// 一次失败固化成 24 小时的空白。
pub fn apps(data_dir: &Path) -> Vec<UwpApp> {
    let now = now_ms();
    if let Some(cached) = load_cached(data_dir, now) {
        return cached;
    }
    let scanned = enumerate(data_dir);
    if scanned.is_empty() {
        return Vec::new();
    }
    store(data_dir, &scanned, now);
    scanned
}

/// 读缓存。文件不存在 / 版本不符 / 过期 / 坏 JSON 一律 `None`（当作没缓存）。
pub fn load_cached(data_dir: &Path, now_ms: u64) -> Option<Vec<UwpApp>> {
    let bytes = std::fs::read(cache_path(data_dir)).ok()?;
    let parsed = parse_cache(&bytes)?;
    // 时钟回拨（`now < scannedAt`）按过期处理：宁可重扫，也不要拿未来时间戳的缓存。
    if now_ms < parsed.scanned_at || now_ms - parsed.scanned_at > TTL_MS {
        return None;
    }
    // 空列表当无效缓存：写盘时已经拒了空，这里再扭一道是为了兼容旧版/手改的文件 ——
    // 一份「有效期内但 0 条」的缓存会让 UWP 应用静默消失一整天（旧实现踩过）。
    if parsed.apps.is_empty() {
        return None;
    }
    Some(parsed.apps)
}

/// 写缓存。**空列表直接拒绝**（旧实现那条 24 小时空白缓存的坑）。
fn store(data_dir: &Path, apps: &[UwpApp], now_ms: u64) -> bool {
    if apps.is_empty() {
        return false;
    }
    let payload = serde_json::json!({
        "version": CACHE_VERSION,
        "scannedAt": now_ms,
        "apps": apps
            .iter()
            .map(|app| serde_json::json!({ "name": app.name, "path": app.path }))
            .collect::<Vec<_>>(),
    });
    let Ok(text) = serde_json::to_vec(&payload) else {
        return false;
    };
    // 先写临时文件再 rename：半截 JSON 会让「有缓存」和「没缓存」都判错。
    let target = cache_path(data_dir);
    let temp = target.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_err() {
        return false;
    }
    std::fs::rename(&temp, &target).is_ok()
}

struct Cached {
    scanned_at: u64,
    apps: Vec<UwpApp>,
}

/// 解析缓存文件。`version` 不符 → `None`。
fn parse_cache(bytes: &[u8]) -> Option<Cached> {
    let value: serde_json::Value = serde_json::from_slice(strip_bom(bytes)).ok()?;
    let version = value.get("version")?.as_u64()? as u32;
    if version != CACHE_VERSION {
        return None;
    }
    let scanned_at = value.get("scannedAt")?.as_u64()?;
    let apps = parse_row_list(value.get("apps")?);
    Some(Cached { scanned_at, apps })
}

/// 解析脚本产出的原始 JSON：`[{name, appId}]`，单个对象也算。
///
/// 为什么要容这个：PowerShell 的 `ConvertTo-Json` 对**单元素数组**会吐一个对象
/// 而不是数组（经典坑），第一次跑在小机器上就只会有 1 条。
pub fn parse_script_output(bytes: &[u8]) -> Vec<UwpApp> {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(strip_bom(bytes)) else {
        return Vec::new();
    };
    collect_rows(&value)
}

fn parse_row_list(value: &serde_json::Value) -> Vec<UwpApp> {
    collect_rows(value)
}

fn collect_rows(value: &serde_json::Value) -> Vec<UwpApp> {
    let mut out: Vec<UwpApp> = Vec::new();
    let mut push_row = |row: &serde_json::Value| {
        let Some(name) = row.get("name").and_then(|v| v.as_str()) else {
            return;
        };
        let raw_id = row
            .get("appId")
            .or_else(|| row.get("id"))
            // 缓存的形状（已经过 [`classify`] 的落盘结果）：`path` 就是最终目标。
            .or_else(|| row.get("path"))
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let name = name.trim();
        let Some(path) = classify(raw_id) else {
            return;
        };
        // 只收**真的能启动**的：AppsFolder 里还摆着大批桌面应用（还带 GUID 相对路径的
        // 卸载器，如 `{6D809377-...}\Tencent\Weixin\Uninstall.exe`）。它们要么和 `.lnk`
        // 重复，要么根本点不开 —— 点一下弹「目标不存在」比搜不到更难受。
        if !is_launchable(&path) {
            return;
        }
        if name.is_empty() || out.iter().any(|existing| existing.path == path) {
            return;
        }
        out.push(UwpApp {
            name: name.to_string(),
            path,
        });
    };
    match value {
        serde_json::Value::Array(rows) => rows.iter().for_each(&mut push_row),
        // 单元素数组被序列化成对象时的形状。
        serde_json::Value::Object(_) => push_row(value),
        _ => {}
    }
    out
}

/// 把一个原始 Id 变成可启动的目标。返回 `None` 表示这条不要。
///
/// 三种形状（旧实现 §8「AppsFolder 中路径型 AppId 直接用 exe 路径入池」）：
/// - 含 `!` 的 AUMID（`Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`）→ 加 `shell:AppsFolder\` 前缀；
/// - `.exe` 结尾的经典应用 → 原样当路径；
/// - 已经是 `shell:AppsFolder\...` → 原样。
fn classify(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.starts_with("http:") || raw.starts_with("https:") {
        return None;
    }
    if raw.to_lowercase().starts_with("shell:appsfolder") {
        return Some(raw.to_string());
    }
    if raw.contains('!') {
        return Some(format!("{APPS_FOLDER}{raw}"));
    }
    if raw.to_lowercase().ends_with(".exe") {
        return Some(raw.to_string());
    }
    // 既不是 AUMID 也不是 exe：多半是文件夹或空壳条目，不收录。
    None
}

/// 这个目标能不能真启动。
///
/// `shell:` 命名空间算能（由 shell 解析）；其余按文件存在性判 ——
/// 这一步是 T-358 真机验证时才补的：枚举出来的桌面应用里面，卸载器的路径形如
/// `{6D809377-...}\Tencent\Weixin\Uninstall.exe`（已知文件夹 GUID 相对路径），
/// `Path::exists` 为假、`ShellExecuteW` 也打不开。
fn is_launchable(path: &str) -> bool {
    if path.to_ascii_lowercase().starts_with("shell:") {
        return true;
    }
    Path::new(path).exists()
}

/// 调 PowerShell 枚举一次，读它落下的文件。
fn enumerate(data_dir: &Path) -> Vec<UwpApp> {
    let raw_path = data_dir.join("uwp-apps.raw.json");
    let _ = std::fs::remove_file(&raw_path);
    let script = build_script(&raw_path);
    if !run_powershell(&script) {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(&raw_path) else {
        return Vec::new();
    };
    let _ = std::fs::remove_file(&raw_path);
    parse_script_output(&bytes)
}

/// 枚举脚本。落进 `out_path` 的字节是**无 BOM 的 UTF-8**（见模块头的「落文件」）。
fn build_script(out_path: &Path) -> String {
    // PowerShell 里单引号字符串不转义，路径里的 `'` 要自己补成两个。
    let literal = out_path.to_string_lossy().replace('\'', "''");
    format!(
        "$ErrorActionPreference='Stop';\
$shell=New-Object -ComObject Shell.Application;\
$folder=$shell.Namespace('shell:AppsFolder');\
if($null -eq $folder){{exit 3}};\
$rows=@();\
foreach($item in $folder.Items()){{\
$name=$item.Name;\
$id=$item.Path;\
if([string]::IsNullOrWhiteSpace($id)){{$id=$folder.GetDetailsOf($item,2)}};\
if([string]::IsNullOrWhiteSpace($id)){{$id=$folder.GetDetailsOf($item,0)}};\
if([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($id)){{continue}};\
$rows+=[pscustomobject]@{{name=$name;appId=$id}};\
}};\
$json=ConvertTo-Json -InputObject $rows -Depth 3 -Compress;\
if($null -eq $json){{$json='[]'}};\
$utf8=New-Object System.Text.UTF8Encoding($false);\
[System.IO.File]::WriteAllText('{literal}',$json,$utf8);"
    )
}

/// 跑 `powershell.exe`。返回是否正常退出。
fn run_powershell(script: &str) -> bool {
    use std::os::windows::process::CommandExt;
    /// `CREATE_NO_WINDOW`：不加这一句会闪一个控制台窗口，而且抢焦点（旧实现同坑）。
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output();
    matches!(output, Ok(result) if result.status.success())
}

/// 去掉 UTF-8 BOM（有些 PowerShell 版本仍会写出来）。
fn strip_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests;
