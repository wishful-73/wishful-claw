//! `app:system-info`（T-079，2026-11-05）。
//!
//! 为什么必须实现
//! ------------
//! 唯一调用方是 `src/renderer/src/lib/auth/oauth-utils.ts:106`
//! （`getAppSystemInfo`），拿到的四个字段拼成 Kimi / Moonshot OAuth 的
//! 设备指纹请求头：
//!
//! | 字段 | 落到哪个头 |
//! |---|---|
//! | `machineName` | `X-Msh-Device-Name` |
//! | `platform` + `arch` + `release` | `X-Msh-Device-Model` |
//! | `release` | `X-Msh-Os-Version` |
//!
//! 壳此前没有这个本地实现，调用落进 `bridge::guess_worker_method` 猜成
//! 某个 worker 方法（worker 侧 `system-info` / `machineName` 零命中），
//! 前端 `catch` 之后只兜出 `{ platform }`。结果是三个头全部退化成占位值。
//!
//! **这条缺口不会自己暴露**：服务端不校验这几个头，登录照样成功。
//! 只有翻抓包才会发现 `X-Msh-Device-Model` 一直是 `Windows 10 Unknown`。
//!
//! 为什么不能直接透传 `sysinfo` 的原始值
//! ----------------------------------
//! 渲染层是按 **Node 的语义**消费的（旧实现 Electron 侧原样返回
//! `os.hostname()` / `process.platform` / `process.arch` / `os.release()`）：
//!
//! - `arch`：Node 给 `x64`，`sysinfo` 给 `x86_64`。直接透传会让
//!   `normalizeMoonshotArch` 落到 `charAt(0).toUpperCase() + slice(1)`
//!   分支，`X-Msh-Device-Model` 变成 `Windows 11 X86_64`。
//! - `release`：Node 在 Windows 上恒为 `10.0.<build>`（`RtlGetVersion`
//!   报的 major 就是 10，Win11 也一样），而 `sysinfo::os_version()` 给的是
//!   `"11 (26100)"` 这种带括号的展示串。渲染层用
//!   `release.split('.').pop()` 取 build 判 Win10/Win11 ——
//!   喂 `"11 (26100)"` 会得到 `NaN`，直接判成 Windows 10。
//!
//! 所以这里做的是**形状对齐**，不是重新发明语义。

use serde_json::{json, Value as JsonValue};

/// 一次系统信息快照，字段名与渲染层 `AppSystemInfoPayload` 一一对应。
///
/// 用 `Option<String>` 而不是空串：拿不到的字段**不出现**在 JSON 里，
/// 让渲染层的 `?.` / `||` 兜底逻辑按原设计生效（它给的是 `unknown`）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SystemInfo {
    pub machine_name: Option<String>,
    pub platform: Option<String>,
    pub arch: Option<String>,
    pub release: Option<String>,
}

impl SystemInfo {
    /// 转成渲染层消费的 JSON。值为 `None` 的字段直接省略。
    pub fn to_json(&self) -> JsonValue {
        let mut map = serde_json::Map::new();
        if let Some(value) = &self.machine_name {
            map.insert("machineName".into(), json!(value));
        }
        if let Some(value) = &self.platform {
            map.insert("platform".into(), json!(value));
        }
        if let Some(value) = &self.arch {
            map.insert("arch".into(), json!(value));
        }
        if let Some(value) = &self.release {
            map.insert("release".into(), json!(value));
        }
        JsonValue::Object(map)
    }
}

/// 读当前机器的系统信息。
///
/// 任何一项读失败都只是让该字段消失，**不整体失败**：OAuth 登录不能因为
/// 拿不到主机名就整条请求发不出去。
pub fn system_info() -> JsonValue {
    collect().to_json()
}

fn collect() -> SystemInfo {
    SystemInfo {
        machine_name: non_empty(sysinfo::System::host_name().ok()),
        platform: Some(platform_name()),
        arch: Some(node_arch(&sysinfo::System::cpu_arch())),
        release: non_empty(sysinfo::System::kernel_version().ok()).map(|build| {
            node_release(&build)
        }),
    }
}

/// `process.platform` 的取值。渲染层的 `buildMoonshotDeviceModel` 只认
/// `win32` / `darwin` 两个特例，其余走通用分支 —— 所以这里必须是 Node
/// 的命名，不能是 `sysinfo` 的 `windows` / `macos`。
fn platform_name() -> String {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
    .to_string()
}

/// `sysinfo` 的架构名 → Node `process.arch` 的命名。
///
/// 只映射已知别名，其余原样小写透传（不认识的架构让渲染层走通用分支，
/// 比在这里瞎猜一个值强）。
fn node_arch(raw: &str) -> String {
    match raw.trim().to_lowercase().as_str() {
        "x86_64" | "amd64" => "x64".into(),
        "aarch64" => "arm64".into(),
        "x86" => "ia32".into(),
        other => other.to_string(),
    }
}

/// `sysinfo::kernel_version()` → Node `os.release()` 的形状。
///
/// - Windows：`sysinfo` 给裸 build 号（`"26100"`），Node 给 `"10.0.26100"`。
///   渲染层靠 `split('.').pop()` 取 build 判 Win11（`>= 22000`），
///   所以前缀 `10.0.` 是**判据的一部分**，不是装饰。
/// - macOS / Linux：`sysinfo` 的 kernel version 本身就是 Node `os.release()`
///   的同一来源（Darwin / Linux 内核串），原样用。
fn node_release(raw: &str) -> String {
    let raw = raw.trim();
    if cfg!(target_os = "windows") {
        // 已经是 `a.b.c` 形态就别再套前缀（防御未来 sysinfo 改口径）。
        if raw.matches('.').count() >= 2 {
            raw.to_string()
        } else {
            format!("10.0.{raw}")
        }
    } else {
        raw.to_string()
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 反向验证：把 `node_arch` 的 `x86_64` 分支删掉，这条必须变红。
    #[test]
    fn arch_is_mapped_to_node_naming() {
        assert_eq!(node_arch("x86_64"), "x64");
        assert_eq!(node_arch("amd64"), "x64");
        assert_eq!(node_arch("aarch64"), "arm64");
        assert_eq!(node_arch("x86"), "ia32");
        // 已是 Node 口径的值不该被改坏
        assert_eq!(node_arch("arm64"), "arm64");
        assert_eq!(node_arch("X64"), "x64");
        // 不认识的原样透传，不瞎猜
        assert_eq!(node_arch("riscv64"), "riscv64");
    }

    /// 反向验证：把 `node_release` 的 `10.0.` 前缀去掉，Windows 上这条必须变红。
    ///
    /// 这是本模块最容易写错的一处 —— 渲染层 `buildMoonshotDeviceModel` 用
    /// `release.split('.').pop()` 取 build，只有 `10.0.<build>` 才拿得到数字。
    #[test]
    fn release_carries_windows_build() {
        let value = node_release("26100");
        if cfg!(target_os = "windows") {
            assert_eq!(value, "10.0.26100");
            let build: u32 = value.split('.').last().unwrap().parse().unwrap();
            // 渲染层的判据本身，锁住「Win11 能判出来」
            assert!(build >= 22000);
        } else {
            assert_eq!(value, "26100");
        }
    }

    /// 已是三段式的不重复加前缀。
    #[test]
    fn release_is_idempotent() {
        assert_eq!(node_release("10.0.22631"), "10.0.22631");
    }

    /// 平台名必须是 Node 口径：`win32` / `darwin`，不是 `windows` / `macos`。
    #[test]
    fn platform_uses_node_naming() {
        let value = platform_name();
        if cfg!(target_os = "windows") {
            assert_eq!(value, "win32");
        } else if cfg!(target_os = "macos") {
            assert_eq!(value, "darwin");
        }
        assert_ne!(value, "windows");
        assert_ne!(value, "macos");
    }

    /// `None` 字段不出现，而不是变成 `null` —— 渲染层用 `?.` 判存在。
    #[test]
    fn missing_fields_are_omitted() {
        let info = SystemInfo {
            machine_name: None,
            platform: Some("win32".into()),
            arch: Some("x64".into()),
            release: None,
        };
        let value = info.to_json();
        let object = value.as_object().unwrap();
        assert_eq!(object.len(), 2);
        assert!(!object.contains_key("machineName"));
        assert!(!object.contains_key("release"));
        assert_eq!(object.get("platform").unwrap(), "win32");
    }

    /// 端到端形状：真实机器上四个字段都该有值。
    #[test]
    fn real_machine_has_all_fields() {
        let info = collect();
        assert!(info.platform.is_some(), "platform 恒有值");
        assert!(info.arch.is_some(), "arch 恒有值");
        assert!(
            info.release.is_some(),
            "release 读不到说明 kernel_version 失败，OAuth 头会退化成空"
        );
        assert!(
            info.machine_name.is_some(),
            "host_name 读不到，X-Msh-Device-Name 会退化成 unknown"
        );

        // arch 必须是 Node 口径，渲染层的 normalizeMoonshotArch 只认 x64/arm64/ia32
        let arch = info.arch.unwrap();
        assert!(
            ["x64", "arm64", "ia32", "arm"].contains(&arch.as_str()),
            "arch={arch} 不是 Node process.arch 的口径"
        );
    }
}
