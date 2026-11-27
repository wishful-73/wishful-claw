//! 索引条目本体：字段、序列化、以及搜索用的匹配变体（首字母 / 紧凑形 / 拼音）。

use serde_json::{json, Value as JsonValue};

/// 索引里的一条应用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppEntry {
    pub name: String,
    /// 启动目标：`.lnk` / `.exe` 绝对路径，或 `syscmd:` 前缀的命令。
    pub path: String,
    /// 小写词首 / camelCase 首字母（`"Wishful Claw"` → `"wc"`）。
    pub initials: String,
    /// 去掉分隔符并小写（`"Wishful Claw"` → `"wishfulclaw"`）。
    pub compact: String,
    /// 无调全拼，只对含中文的名字算。
    pub pinyin_full: Option<String>,
    /// 拼音首字母，只对含中文的名字算。
    pub pinyin_initials: Option<String>,
    /// 来自启动历史（渲染层打「历史」标）。
    pub is_history: bool,
    /// 系统设置条目（渲染层打「系统」标）。
    pub is_system: bool,
}

impl AppEntry {
    /// 建一条索引项，顺手算好所有匹配变体。
    pub(super) fn new(name: &str, path: &str, is_history: bool, is_system: bool) -> Self {
        let (pinyin_full, pinyin_initials) = pinyin_variants(name);
        Self {
            name: name.to_string(),
            path: path.to_string(),
            initials: compute_initials(name),
            compact: compact_form(name),
            pinyin_full,
            pinyin_initials,
            is_history,
            is_system,
        }
    }

    /// 序列化成渲染层 `AppShortcut` 的形状。
    ///
    /// 只写**非空**的可选字段：渲染层是 `iconDataUrl?: string` 这种可选类型，
    /// 多塞一堆 `null` 不会崩，但 `JSON.stringify` 出来的 payload 会大一圈，
    /// 每次搜索都要过一次 IPC。
    pub(super) fn to_json(&self) -> JsonValue {
        let mut value = json!({
            "name": self.name,
            "path": self.path,
        });
        let object = value.as_object_mut().expect("json! 造的一定是对象");
        if let Some(full) = &self.pinyin_full {
            object.insert("pinyinFull".into(), json!(full));
        }
        if let Some(initials) = &self.pinyin_initials {
            object.insert("pinyinInitials".into(), json!(initials));
        }
        if !self.initials.is_empty() {
            object.insert("initials".into(), json!(self.initials));
        }
        if !self.compact.is_empty() {
            object.insert("compact".into(), json!(self.compact));
        }
        if self.is_history {
            object.insert("isHistory".into(), json!(true));
        }
        if self.is_system {
            object.insert("isSystem".into(), json!(true));
        }
        value
    }
}

/// 拼出拼音两种形态。非中文名字返回 `(None, None)`。
///
/// 旧实现 `app-scan.ts:43` 是同一口径：只有 `/[\u4e00-\u9fff]/` 命中的名字才算。
/// 纯英文名字算出来的「拼音」就是它自己，加进去只让 payload 变大。
fn pinyin_variants(name: &str) -> (Option<String>, Option<String>) {
    if !name.chars().any(is_han) {
        return (None, None);
    }
    // `to_pinyin_vec` 对非汉字字符原样返回（`Pinyin::plain` 等于该字符本身），
    // 所以「微信 WeChat」→ `["wei","xin"," ","WeChat"]`，join 之后仍然能前缀匹配。
    let full: String = pinyin::to_pinyin_vec(name, pinyin::Pinyin::plain)
        .concat()
        .to_lowercase();
    let initials: String = pinyin::to_pinyin_vec(name, pinyin::Pinyin::first_letter)
        .concat()
        .to_lowercase();
    // 算出来跟原名一样（比如全角标点组成的名字）就没意义，别塞进索引。
    let full = if full.is_empty() { None } else { Some(full) };
    let initials = if initials.is_empty() { None } else { Some(initials) };
    (full, initials)
}

pub(super) fn is_han(ch: char) -> bool {
    matches!(ch, '\u{4e00}'..='\u{9fff}')
}

/// 词首 / camelCase 首字母，对齐旧实现 `app-scan.ts:142` `computeInitials`。
///
/// 逐字符判边界（分隔符之后、或小写/汉字后紧跟大写），拼成 lowercase 串。
/// `"Wishful Claw"` / `"wishfulClaw"` / `"WeChat"` 都得到 `"wc"`。
fn compute_initials(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut initials = String::new();
    let mut prev = ' ';
    for (index, &ch) in chars.iter().enumerate() {
        let boundary = index == 0
            || prev == ' '
            || prev == '-'
            || prev == '_'
            || prev == '.'
            || ((prev.is_lowercase() || is_han(prev)) && ch.is_uppercase());
        if boundary {
            initials.push(ch);
        }
        prev = ch;
    }
    initials.to_lowercase()
}

/// 去掉分隔符并小写，对齐旧实现 `app-list.ts:100`
/// （`name.replace(/[\s\-_.]+/g, '').toLowerCase()`）。
fn compact_form(name: &str) -> String {
    name.chars()
        .filter(|ch| !matches!(ch, ' ' | '-' | '_' | '.'))
        .collect::<String>()
        .to_lowercase()
}
