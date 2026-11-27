//! 应用索引：扫描开始菜单 / 桌面快捷方式，算匹配变体，打分排序（T-175）。
//!
//! 对应旧实现 `src/main/quick-launcher/app-scan.ts`（扫描 + 变体）与
//! `app-list.ts`（合并 + 打分 + 缓存）。
//!
//! ## 分片
//!
//! | 文件 | 职责 |
//! |---|---|
//! | [`entry`] | `AppEntry` 字段、JSON 形状、首字母 / 紧凑形 / 拼音变体 |
//! | [`scan`] | `.lnk` 扫描（四个根目录、跳过规则、同名去重） |
//! | [`settings`] | `syscmd:` 系统入口静态表 |
//! | [`rank`] | 打分权重、单条分数、搜索排序与 50 条上限 |
//! | [`merge`] | 合并顺序（历史 → 自定义 → 快捷方式 → UWP → 系统）+ 5 分钟缓存 |
//! | [`uwp`] | `shell:AppsFolder` 枚举（T-358）+ 24 小时文件缓存 |
//!
//! ## 相对旧实现砍掉了什么，为什么
//!
//! | 旧实现能力 | 本仓 | 理由 |
//! |---|---|---|
//! | 开始菜单 `.lnk` 扫描 | ✅ 做 | 主体 |
//! | 桌面 `.lnk` 扫描 | ✅ 做 | 旧实现 `app-scan.ts:25` 同款，成本为零 |
//! | 自定义应用 | ✅ 做 | 配置里存路径，直接进索引 |
//! | 启动历史置顶 | ✅ 做 | 加 1000 分，与旧实现 `app-list.ts:214` 一致 |
//! | 拼音全拼 / 首字母 | ✅ 做 | 中文应用的主要搜法 |
//! | **UWP（`shell:AppsFolder`）** | ✅ 做（T-358） | 枚举走 PowerShell 落文件（不读管道，避开控制台代码页），24 小时缓存；**图标暂不取**，UWP 图标要 `Package` API，`SHGetFileInfoW` 对命名空间路径无效。见 [`uwp`] |
//! | **图标提取（PE 资源 / HICON→PNG）** | ❌ 不做 | 渲染层 `launcher/main.tsx:299` 已经处理了 `iconDataUrl` 缺失 —— 回落到**名字首字母方块**（`:302` `app.name.charAt(0)`）。先上有搜索有启动，图标是纯观感。见需求单 §8 |
//! | **Windows 系统设置条目** | ✅ 做 | 纯数据表（`syscmd:` 前缀），不依赖 COM，几十行换一批「输入 显示 就能开设置页」的命中 |
//!
//! ## `.lnk` 为什么不用 crate 解析
//!
//! 扫描出来的是**文件路径**，不是目标 exe：启动一个 `.lnk` 直接 `ShellExecute`
//! 就等价于双击它，图标也由系统负责。唯一需要目标路径的地方是**去重键**
//! （旧实现 `resolveTargetKey`）—— 那里解析失败会回落到 `.lnk` 自己的路径，
//! 结果是「同一个应用的两个快捷方式各占一条」，属于可见但无害的降级。
//!
//! 为这点收益引一个 `.lnk` 二进制解析 crate（还得处理 shell item id list 变体）
//! 不划算。第一版按 `.lnk` 路径去重，`docs` 里记成已知差距。

mod entry;
mod merge;
mod rank;
mod scan;
mod settings;
mod uwp;

pub use entry::AppEntry;
pub use merge::{recent, Index};
pub use rank::search;
pub use settings::SYS_CMD_PREFIX;

use serde_json::Value as JsonValue;

/// 这条条目该不该去取图标。
///
/// `syscmd:` 条目一律不取：它不是文件路径，`SHGetFileInfoW` 对一个不存在的路径
/// 只会给一张白纸图标；而「首字母方块 + 系统标」对设置入口反而更好认（T-357 §四）。
///
/// `shell:AppsFolder\<AUMID>` 同样不取（T-358）：图标得从包清单 / `Package` API 拿，
/// `SHGetFileInfoW` 对命名空间路径只会返回空 —— 拿到空还多烧一次 shell 调用。
fn wants_icon(path: &str, is_system: bool) -> bool {
    !is_system
        && !path.trim().is_empty()
        && !path.starts_with(SYS_CMD_PREFIX)
        && !path.to_ascii_lowercase().starts_with("shell:")
}

/// 把条目转成渲染层要的 JSON 数组，并给能取到图标的条目补上 `iconDataUrl`（T-357）。
///
/// 搜索与「最近」两条路都要走这个 —— 不然同一应用在搜索列表里有图标、
/// 下次唤出（走 recent）又变回字母方块，看起来像时灵时不灵。
pub fn to_json_list_with_icons(entries: &[AppEntry]) -> JsonValue {
    JsonValue::Array(
        entries
            .iter()
            .map(|entry| {
                let mut value = entry.to_json();
                if wants_icon(&entry.path, entry.is_system) {
                    // 取不到就不写这个字段：渲染层对缺失与 `null` 都是回落方块，
                    // 但少写一个 `null` 能让每次搜索的 payload 小一圈。
                    if let Some(icon) = super::icons::app_icon_data_url(&entry.path) {
                        if let Some(object) = value.as_object_mut() {
                            object.insert("iconDataUrl".into(), JsonValue::String(icon));
                        }
                    }
                }
                value
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, path: &str) -> AppEntry {
        AppEntry::new(name, path, false, false)
    }

    /// 旧实现 `app-scan.ts:142` 的注释例子逐条对齐。
    #[test]
    fn initials_follow_main_repo_examples() {
        assert_eq!(entry("Wishful Claw", "a.lnk").initials, "wc");
        assert_eq!(entry("wishfulClaw", "b.lnk").initials, "wc");
        assert_eq!(entry("WeChat", "c.lnk").initials, "wc");
        // 汉字算词首边界的一部分：`微信` 只有首字，后面没有大写可判。
        assert_eq!(entry("微信", "d.lnk").initials, "微");
    }

    #[test]
    fn compact_strips_separators() {
        assert_eq!(entry("Wishful Claw", "a.lnk").compact, "wishfulclaw");
        assert_eq!(entry("a-b_c.d", "b.lnk").compact, "abcd");
    }

    /// 中文名必须算出全拼和首字母，英文名一个都不算。
    #[test]
    fn pinyin_only_for_chinese_names() {
        let weixin = entry("微信", "a.lnk");
        assert_eq!(weixin.pinyin_full.as_deref(), Some("weixin"));
        assert_eq!(weixin.pinyin_initials.as_deref(), Some("wx"));

        let notepad = entry("Notepad", "b.lnk");
        assert!(notepad.pinyin_full.is_none());
        assert!(notepad.pinyin_initials.is_none());
    }

    /// JSON 形状必须带渲染层读的字段名。
    #[test]
    fn json_uses_renderer_field_names() {
        let weixin = AppEntry::new("微信", "C:\\wx.lnk", true, false);
        let value = weixin.to_json();
        assert_eq!(value["name"], "微信");
        assert_eq!(value["pinyinFull"], "weixin");
        assert_eq!(value["pinyinInitials"], "wx");
        assert_eq!(value["isHistory"], true);
        assert!(value.get("isSystem").is_none(), "非系统项不该塞 isSystem");

        let system = AppEntry::new("服务", "syscmd:services.msc", false, true);
        assert_eq!(system.to_json()["isSystem"], true);
    }

    /// 列表包装就是数组。
    ///
    /// 只留 `to_json_list_with_icons` 一条出口：T-357 之前那个不带图标的
    /// `to_json_list` 已经没有调用方，留着就是一段永远跑不到的代码。
    #[test]
    fn json_list_is_array() {
        let list = to_json_list_with_icons(&[entry("Notepad", "n.lnk")]);
        let items = list.as_array().expect("数组");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["name"], "Notepad");
    }

    /// T-357：系统设置条目不取图标，真路径才取。
    #[test]
    fn only_real_paths_want_icons() {
        assert!(wants_icon("C:\\ProgramData\\a.lnk", false));
        assert!(!wants_icon("syscmd:ms-settings:display", true));
        // 即使标记忘了置，`syscmd:` 前缀也要挡一层。
        assert!(!wants_icon("syscmd:services.msc", false));
        assert!(!wants_icon("   ", false));
        // T-358：`shell:AppsFolder` 是命名空间不是文件，取不到图标
        assert!(!wants_icon("shell:AppsFolder\\Microsoft.X!App", false));
    }

    /// T-357：系统条目过一趟填图标的序列化后仍然不带 `iconDataUrl`（也不碰系统调用）。
    #[test]
    fn system_entries_never_carry_icon_field() {
        let system = AppEntry::new("服务", "syscmd:services.msc", false, true);
        let list = to_json_list_with_icons(&[system]);
        let item = &list.as_array().expect("array")[0];
        assert!(item.get("iconDataUrl").is_none());
        assert_eq!(item["isSystem"], serde_json::json!(true));
    }
}
