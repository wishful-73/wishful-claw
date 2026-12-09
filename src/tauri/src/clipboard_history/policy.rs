//! 剪贴板历史的纯策略函数：摘要 / 指纹 / 淘汰 / 插入 / 去重。
//!
//! 全部是**纯函数**（入参进、值出），不碰 IO / 锁 / 窗口 —— 这是整个剪贴板模块
//! 唯一的可单测面，边界都在这里。
//!
//! 淘汰规则照旧实现 `clipboard-enhancer.ts:63-69` 的默认配置；顺序不可调换：
//! **先按天数清，再按条数砍**。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use super::model::{Config, Entry};

/// 摘要长度上限。
///
/// 旧实现 `clipboard-enhancer.ts` 的 `preview` 是给 420 px 宽的列表用的，
/// 按一行 40 个全角字符算，120 字符足够三行。**按字符数截，不是字节数** ——
/// 中文一个字 3 字节，按字节截会把字劈成半个。
pub(super) const PREVIEW_MAX_CHARS: usize = 120;

/// 生成摘要：折掉所有空白成单空格，再按字符截断。
pub fn make_preview(text: &str) -> String {
    let flattened: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    // `chars()` 而不是字节切片 —— 见 PREVIEW_MAX_CHARS 的注释。
    let truncated: String = flattened.chars().take(PREVIEW_MAX_CHARS).collect();
    if truncated.len() < flattened.len() {
        // 只有真截断过才补省略号。用字符数比较会误判（见上），这里比的是实际长度。
        format!("{}…", truncated.trim_end())
    } else {
        truncated
    }
}

/// 内容指纹，用于去重。
///
/// 为什么用 hash 不用原文：原文可能是几 MB 的图片 base64，拿它当比较键每次都要
/// 整串比一遍。hash 是 8 字节定长，比较是常数时间。
///
/// **不做「保留原文 + 比对 hash」的双保险** —— hash 碰撞在这个场景（每台机器最多
/// 100 条、单次会话几千次复制）概率可以忽略，而双保险要留原文，等于把内存占用
/// 翻倍，跟本需求「别为了功能把内存搞大」的初衷相反。
pub fn fingerprint(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// 图片条目的指纹：按文件名 + 尺寸算。
///
/// 图片内容已经落在 `clipboard-images/` 里，文件名是内容哈希（旧实现同款做法），
/// 所以拿文件名当指纹就够了。
pub fn image_fingerprint(file: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    "image:".hash(&mut hasher);
    file.hash(&mut hasher);
    hasher.finish()
}

/// 淘汰 + 去重。**纯函数**：输入原列表，输出新列表，不改入参。
///
/// `now` 是当前毫秒时间戳，从外面传进来 —— 让测试能控制"现在几点"，
/// 而不是写死 `SystemTime::now()` 然后测不出天数边界。
///
/// 步骤顺序（不可调换，理由见文件头）：
/// 1. 按 `max_days` 清掉过期的**非固定项**
/// 2. 按 `max_items` 从尾部砍**非固定项**
/// 3. 固定项始终保留，即使超出 `max_items`
///
/// **时间基准是 `lastUsed ?? timestamp`**（旧实现 `clipboard-enhancer.ts:220` 同款）：
/// 一条 3 天前复制、今天又用过一次的条目，按 `timestamp` 判会算成 3 天前 —— 但它
/// 今天刚被用过，不该过期。`copy` 时会同时刷新这两个字段，所以对 `copy` 过的条目
/// 两者一致；只有「复制后又被用过」的分叉才需要 `lastUsed`。
/// 淘汰（不给淘汰出来的条目）。生产路径一律走 [`prune_collect`]，
/// 这个包装只给单测与「只关心留下什么」的调用方留着。
#[cfg(test)]
pub fn prune(entries: Vec<Entry>, config: &Config, now: i64) -> Vec<Entry> {
    prune_collect(entries, config, now).0
}

/// 与 [`prune`] 同一套规则，但**把被淘汰的条目也交出来**（T-597：条目走了，
/// 盘上那张 png 也得跟着走）。纯函数依旧不碰 IO —— 删文件是 `store.rs` 的活。
pub fn prune_collect(
    entries: Vec<Entry>,
    config: &Config,
    now: i64,
) -> (Vec<Entry>, Vec<Entry>) {
    // `maxDays <= 0` 表示不按天数清（旧实现 `purgeExpired` 开头就 return）。
    let cutoff = if config.max_days == 0 {
        i64::MIN
    } else {
        now - (config.max_days as i64) * 24 * 60 * 60 * 1000
    };

    // 第 1 步：过期清理。固定项永不过期 —— 用户明确说"这条留着"。
    let mut removed: Vec<Entry> = Vec::new();
    let mut kept: Vec<Entry> = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.is_pinned() {
            kept.push(entry);
            continue;
        }
        let reference = entry.last_used.unwrap_or(entry.timestamp);
        if reference >= cutoff {
            kept.push(entry);
        } else {
            removed.push(entry);
        }
    }

    // 第 2 步：条数上限。列表是**新在前**（渲染层拿到的顺序就是显示顺序），
    // 所以从尾部砍。固定项不占名额也不算被砍的对象。
    let pinned_count = kept.iter().filter(|entry| entry.is_pinned()).count();
    let non_pinned_budget = config.max_items.saturating_sub(pinned_count);
    let mut seen_non_pinned = 0usize;

    kept.retain(|entry| {
        if entry.is_pinned() {
            return true;
        }
        seen_non_pinned += 1;
        let keep = seen_non_pinned <= non_pinned_budget;
        if !keep {
            removed.push(entry.clone());
        }
        keep
    });

    (kept, removed)
}

/// 把一条文本插到列表头部，并做去重。
///
/// 去重语义（旧实现 `clipboard-enhancer.ts:301/320` 的 `unshift` 前会先判）：
/// **同样内容再次复制，把它提到最前并更新时间，不新增一条。**
/// 固定项也一样被提到最前 —— 用户刚复制的就是最新用的。
pub fn push_text(entries: &mut Vec<Entry>, text: &str, now: i64, id: String) {
    let fp = fingerprint(text);
    entries.retain(|entry| {
        // 图片条目永远不参与文本去重。
        if entry.is_image() {
            return true;
        }
        fingerprint(&entry.text) != fp
    });
    entries.insert(
        0,
        Entry {
            id,
            text: text.to_string(),
            kind: None,
            image_file: None,
            image_width: None,
            image_height: None,
            timestamp: now,
            preview: make_preview(text),
            last_used: None,
            pinned: None,
        },
    );
}

/// 图片条目插入。按文件名去重（文件名是内容哈希）。
pub fn push_image(
    entries: &mut Vec<Entry>,
    file: &str,
    width: u32,
    height: u32,
    now: i64,
    id: String,
) {
    let fp = image_fingerprint(file);
    entries.retain(|entry| {
        if !entry.is_image() {
            return true;
        }
        match entry.image_file.as_deref() {
            Some(existing) => image_fingerprint(existing) != fp,
            None => true,
        }
    });
    entries.insert(
        0,
        Entry {
            id,
            text: String::new(),
            kind: Some("image".to_string()),
            image_file: Some(file.to_string()),
            image_width: Some(width),
            image_height: Some(height),
            timestamp: now,
            preview: format!("图片 {}×{}", width, height),
            last_used: None,
            pinned: None,
        },
    );
}

/// `copy` 用：把某条标成"刚用过"（更新时间），并**提到最前**。
///
/// 找不到返回 `false` —— 渲染层拿这个布尔判断要不要提示失败。
pub fn touch(entries: &mut Vec<Entry>, id: &str, now: i64) -> bool {
    let Some(index) = entries.iter().position(|entry| entry.id == id) else {
        return false;
    };
    let mut entry = entries.remove(index);
    entry.last_used = Some(now);
    entry.timestamp = now;
    entries.insert(0, entry);
    true
}

/// 删单条。返回是否真的删掉了。
pub fn delete(entries: &mut Vec<Entry>, id: &str) -> bool {
    let before = entries.len();
    entries.retain(|entry| entry.id != id);
    entries.len() != before
}

/// 固定 / 取消固定。返回是否找到。
///
/// **固定时同时把 `lastUsed` 刷成当前时间**（旧实现 `clipboard-enhancer.ts:473-475` 同款）。
/// 不刷的话，一条 6 天前复制、今天才钉住的条目，明天就会因为「7 天前」被别的规则判走 ——
/// 用户刚钉的就消失了，看起来像钉了个假的。
pub fn toggle_pin(entries: &mut Vec<Entry>, id: &str, now: i64) -> bool {
    match entries.iter_mut().find(|entry| entry.id == id) {
        Some(entry) => {
            let next = !entry.is_pinned();
            entry.pinned = Some(next);
            if next {
                entry.last_used = Some(now);
            }
            true
        }
        None => false,
    }
}
