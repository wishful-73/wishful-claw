//! 打分与搜索：权重表、单条命中分数、结果排序与上限。

use super::entry::AppEntry;

/// 打分权重。数值与旧实现 `app-list.ts:186-214` 逐档一致 ——
/// 这些常数是调出来的手感，自己重设一遍只会让排序看起来「说不清哪里不对」。
pub(super) mod weights {
    pub const EXACT: i32 = 100;
    pub const PREFIX: i32 = 90;
    pub const PINYIN_FULL_PREFIX: i32 = 88;
    pub const PINYIN_INITIALS_PREFIX: i32 = 86;
    pub const INITIALS_EXACT: i32 = 85;
    pub const SUBSTRING_BASE: i32 = 80;
    /// 子串命中位置的惩罚上限（越靠前分越高）。
    pub const SUBSTRING_PENALTY_CAP: usize = 30;
    pub const COMPACT_CONTAINS: i32 = 75;
    pub const INITIALS_CONTAINS: i32 = 70;
    pub const PINYIN_FULL_CONTAINS: i32 = 60;
    pub const PINYIN_INITIALS_CONTAINS: i32 = 58;
    /// 历史条目无条件压过一切非历史条目。
    pub const HISTORY_BOOST: i32 = 1000;
}

/// 单条命中分数。`< 0` 表示没命中。
///
/// 逐档照抄旧实现 `app-list.ts:182-216`。**顺序有意义**：`85`（initials/compact 全等）
/// 必须排在子串命中之前，否则输入 `gc` 会被 Google Chrome 之外的
/// 「某个名字里含 gc 的应用」抢到前面。
pub(super) fn score_for(entry: &AppEntry, query: &str) -> i32 {
    let name = entry.name.to_lowercase();
    let mut score = -1;

    if name == query {
        score = weights::EXACT;
    } else if name.starts_with(query) {
        score = weights::PREFIX;
    } else if entry
        .pinyin_full
        .as_deref()
        .is_some_and(|full| full.starts_with(query))
    {
        score = weights::PINYIN_FULL_PREFIX;
    } else if entry
        .pinyin_initials
        .as_deref()
        .is_some_and(|initials| initials.starts_with(query))
    {
        score = weights::PINYIN_INITIALS_PREFIX;
    } else if entry.initials == query || entry.compact == query {
        score = weights::INITIALS_EXACT;
    } else if let Some(position) = name.find(query) {
        // 位置惩罚：`找` 命中在很后面时分数掉下来。
        score =
            weights::SUBSTRING_BASE - position.min(weights::SUBSTRING_PENALTY_CAP) as i32;
    } else if entry.compact.contains(query) {
        score = weights::COMPACT_CONTAINS;
    } else if entry.initials.contains(query) {
        score = weights::INITIALS_CONTAINS;
    } else if entry
        .pinyin_full
        .as_deref()
        .is_some_and(|full| full.contains(query))
    {
        score = weights::PINYIN_FULL_CONTAINS;
    } else if entry
        .pinyin_initials
        .as_deref()
        .is_some_and(|initials| initials.contains(query))
    {
        score = weights::PINYIN_INITIALS_CONTAINS;
    }

    if score < 0 {
        return -1;
    }
    if entry.is_history {
        score += weights::HISTORY_BOOST;
    }
    score
}

/// 搜索。空关键词返回空列表（渲染层此时显示「最近使用」，不去打 IPC）。
///
/// 最多 50 条，与旧实现 `app-list.ts:219` 同值 —— 渲染层列表按 8 条可视区域虚拟化，
/// 多给的没用，只会让 IPC payload 变大。
pub fn search(entries: &[AppEntry], query: &str) -> Vec<AppEntry> {
    let normalized = query.trim().to_lowercase();
    if normalized.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(i32, &AppEntry)> = entries
        .iter()
        .filter_map(|entry| {
            let score = score_for(entry, &normalized);
            (score >= 0).then_some((score, entry))
        })
        .collect();
    // 分数相同时按名字稳定排，否则每次搜索同一关键词顺序都会跳。
    scored.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| left.1.name.cmp(&right.1.name))
    });
    scored
        .into_iter()
        .take(50)
        .map(|(_, entry)| entry.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, path: &str) -> AppEntry {
        AppEntry::new(name, path, false, false)
    }

    /// 五档优先级：全等 > 前缀 > 拼音全拼前缀 > 拼音首字母前缀 > 子串。
    #[test]
    fn scoring_ladder_is_ordered() {
        let exact = entry("wx", "a.lnk");
        assert_eq!(score_for(&exact, "wx"), weights::EXACT);

        let prefix = entry("wxwork", "b.lnk");
        assert_eq!(score_for(&prefix, "wx"), weights::PREFIX);

        let weixin = entry("微信", "c.lnk");
        assert_eq!(score_for(&weixin, "wei"), weights::PINYIN_FULL_PREFIX);
        assert_eq!(score_for(&weixin, "wx"), weights::PINYIN_INITIALS_PREFIX);

        let contains = entry("MyWeiApp", "d.lnk");
        assert_eq!(
            score_for(&contains, "wei"),
            weights::SUBSTRING_BASE - 2 // `My` 两个字符
        );
    }

    /// 历史条目的 +1000 必须压过任何非历史条目 —— **哪怕是更差的匹配方式**。
    ///
    /// 旧实现 `app-list.ts:214` 就是无条件 `score += 1000`：历史项用「前缀」命中，
    /// 也要排在非历史项的「全等」前面。这是刻意的产品口径 —— 刚用过的应用
    /// 比匹配得更准的陌生应用更可能是你要的。
    #[test]
    fn history_always_leads() {
        let history_prefix = AppEntry {
            is_history: true,
            ..entry("zzz", "h.lnk")
        };
        let plain_exact = entry("wx", "e.lnk");
        // 历史 + 前缀（90 + 1000）压过非历史 + 全等（100）。
        assert!(
            score_for(&history_prefix, "zz") > score_for(&plain_exact, "wx"),
            "历史项必须领先，实际 {} vs {}",
            score_for(&history_prefix, "zz"),
            score_for(&plain_exact, "wx")
        );

        // 同一条目加不加历史，差值正好是 1000。
        let without = entry("zzz", "h.lnk");
        assert_eq!(
            score_for(&history_prefix, "zz") - score_for(&without, "zz"),
            weights::HISTORY_BOOST
        );
    }

    /// 一个都不命中时返回 -1，不能混进结果里。
    #[test]
    fn no_match_returns_negative() {
        assert_eq!(score_for(&entry("Notepad", "n.lnk"), "zzz"), -1);
    }

    /// 空关键词不搜（渲染层此时显示最近使用）。
    #[test]
    fn empty_query_returns_nothing() {
        let entries = vec![entry("Notepad", "n.lnk")];
        assert!(search(&entries, "").is_empty());
        assert!(search(&entries, "   ").is_empty());
    }

    /// 结果上限 50，且分数降序。
    #[test]
    fn search_caps_at_fifty_and_sorts() {
        let entries: Vec<AppEntry> = (0..80)
            .map(|i| entry(&format!("app{i:02}"), &format!("{i}.lnk")))
            .collect();
        let results = search(&entries, "app");
        assert_eq!(results.len(), 50);
        assert_eq!(results[0].name, "app00");
    }
}
