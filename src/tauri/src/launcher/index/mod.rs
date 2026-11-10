//! 应用索引：扫描开始菜单 / 桌面快捷方式，算匹配变体，打分排序（T-175）。
//!
//! 对应主仓 `src/main/quick-launcher/app-scan.ts`（扫描 + 变体）与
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
//! | [`merge`] | 合并顺序（历史 → 自定义 → 快捷方式 → 系统）+ 5 分钟缓存 |
//!
//! ## 相对主仓砍掉了什么，为什么
//!
//! | 主仓能力 | 本仓 | 理由 |
//! |---|---|---|
//! | 开始菜单 `.lnk` 扫描 | ✅ 做 | 主体 |
//! | 桌面 `.lnk` 扫描 | ✅ 做 | 主仓 `app-scan.ts:25` 同款，成本为零 |
//! | 自定义应用 | ✅ 做 | 配置里存路径，直接进索引 |
//! | 启动历史置顶 | ✅ 做 | 加 1000 分，与主仓 `app-list.ts:214` 一致 |
//! | 拼音全拼 / 首字母 | ✅ 做 | 中文应用的主要搜法 |
//! | **UWP（`shell:AppsFolder`）** | ❌ 不做 | 要枚举 COM 命名空间 + 逐个提取图标存 PNG。主仓为此写了 `uwp.ts`（11 KB）+ 24 小时缓存 + 独立图标目录。**没有它不影响主流程**：UWP 应用在开始菜单里几乎都有 `.lnk` 代理（便签这类少数例外）。见 `docs/plans/t3-iter-3/requirements/T-175.md` §8「UWP 应用搜不到」 |
//! | **图标提取（PE 资源 / HICON→PNG）** | ❌ 不做 | 渲染层 `launcher/main.tsx:299` 已经处理了 `iconDataUrl` 缺失 —— 回落到**名字首字母方块**（`:302` `app.name.charAt(0)`）。先上有搜索有启动，图标是纯观感。见需求单 §8 |
//! | **Windows 系统设置条目** | ✅ 做 | 纯数据表（`syscmd:` 前缀），不依赖 COM，几十行换一批「输入 显示 就能开设置页」的命中 |
//!
//! ## `.lnk` 为什么不用 crate 解析
//!
//! 扫描出来的是**文件路径**，不是目标 exe：启动一个 `.lnk` 直接 `ShellExecute`
//! 就等价于双击它，图标也由系统负责。唯一需要目标路径的地方是**去重键**
//! （主仓 `resolveTargetKey`）—— 那里解析失败会回落到 `.lnk` 自己的路径，
//! 结果是「同一个应用的两个快捷方式各占一条」，属于可见但无害的降级。
//!
//! 为这点收益引一个 `.lnk` 二进制解析 crate（还得处理 shell item id list 变体）
//! 不划算。第一版按 `.lnk` 路径去重，`docs` 里记成已知差距。

mod entry;
mod merge;
mod rank;
mod scan;
mod settings;

pub use entry::AppEntry;
pub use merge::{recent, Index};
pub use rank::search;
pub use settings::SYS_CMD_PREFIX;

use serde_json::Value as JsonValue;

/// 把一批条目转成渲染层要的 JSON 数组。
pub fn to_json_list(entries: &[AppEntry]) -> JsonValue {
    JsonValue::Array(entries.iter().map(AppEntry::to_json).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, path: &str) -> AppEntry {
        AppEntry::new(name, path, false, false)
    }

    /// 主仓 `app-scan.ts:142` 的注释例子逐条对齐。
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
    #[test]
    fn json_list_is_array() {
        let list = to_json_list(&[entry("Notepad", "n.lnk")]);
        assert_eq!(list.as_array().map(|a| a.len()), Some(1));
    }
}
