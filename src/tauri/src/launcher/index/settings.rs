//! 系统设置 / 工具入口表（`syscmd:` 前缀的命令，不是文件路径）。

/// 系统设置 / 工具条目的标记前缀（不是文件路径）。与旧实现 `constants.ts:16` 同值。
pub const SYS_CMD_PREFIX: &str = "syscmd:";

/// Windows 系统设置 / 工具的入口表。
///
/// 旧实现 `launcher-system-settings.ts` 有 179 行数据（几十条 `ms-settings:` URI +
/// `.cpl` / `.msc` / `shell:` 命令）。这里取**用户真正常用的那一批**而不是全抄：
/// 那份表里过半是「高级显示设置」「显示适配器属性」这种一年点不了一次的页面，
/// 全塞进索引只会把真正的应用挤下去（搜索结果只显示前 50 条）。
///
/// 格式：`(显示名, 命令)`。命令的启动方式见 [`super::super::launch_system_command`]。
pub const SYSTEM_SETTINGS: &[(&str, &str)] = &[
    ("显示设置", "ms-settings:display"),
    ("声音设置", "ms-settings:sound"),
    ("蓝牙和其他设备", "ms-settings:bluetooth"),
    ("网络和 Internet", "ms-settings:network"),
    ("WLAN", "ms-settings:network-wifi"),
    ("VPN", "ms-settings:network-vpn"),
    ("代理设置", "ms-settings:network-proxy"),
    ("电源和睡眠", "ms-settings:powersleep"),
    ("存储", "ms-settings:storagesense"),
    ("应用和功能", "ms-settings:appsfeatures"),
    ("默认应用", "ms-settings:defaultapps"),
    ("Windows 更新", "ms-settings:windowsupdate"),
    ("时间和语言", "ms-settings:dateandtime"),
    ("区域设置", "ms-settings:regionformatting"),
    ("个性化", "ms-settings:personalization"),
    ("隐私", "ms-settings:privacy"),
    ("任务栏设置", "ms-settings:taskbar"),
    ("开发者选项", "ms-settings:developers"),
    ("环境变量", "rundll32 sysdm.cpl,EditEnvironmentVariables"),
    ("系统属性", "sysdm.cpl"),
    ("设备管理器", "devmgmt.msc"),
    ("磁盘管理", "diskmgmt.msc"),
    ("服务", "services.msc"),
    ("事件查看器", "eventvwr.msc"),
    ("任务计划程序", "taskschd.msc"),
    ("注册表编辑器", "regedit.exe"),
    ("控制面板", "control.exe"),
    ("程序和功能", "appwiz.cpl"),
    ("鼠标设置", "main.cpl"),
    ("键盘设置", "control.exe keyboard"),
    ("区域和语言", "intl.cpl"),
    ("网络连接", "ncpa.cpl"),
    ("系统信息", "msinfo32.exe"),
    ("资源监视器", "resmon.exe"),
    ("命令提示符", "cmd.exe"),
    ("PowerShell", "powershell.exe"),
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// 表里不许有重名 —— 合并时按名字去重，重名会让后一条静默消失。
    #[test]
    fn system_settings_names_are_unique() {
        let names: HashSet<&str> = SYSTEM_SETTINGS.iter().map(|(name, _)| *name).collect();
        assert_eq!(names.len(), SYSTEM_SETTINGS.len(), "系统条目有重名");
    }

    /// 命令不能带 `syscmd:` 前缀 —— 前缀是合并时才拼的，重复拼会拼成两层。
    #[test]
    fn system_settings_commands_are_bare() {
        for (name, command) in SYSTEM_SETTINGS {
            assert!(
                !command.starts_with(SYS_CMD_PREFIX),
                "{name} 的命令不该自带前缀：{command}"
            );
            assert!(!command.is_empty(), "{name} 没有命令");
        }
    }
}
