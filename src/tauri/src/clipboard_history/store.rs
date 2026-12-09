//! 壳级单例：内存里的历史 + 配置，挂在 `AppState.clipboard`。
//!
//! `Mutex` + `dirty` 标记的理由见 `Store` 的文档注释（拆分时刻搬过来的原文）。

use std::path::{Path, PathBuf};

use serde_json::Value as JsonValue;

use super::disk::{
    apply_config_patch, load_config, load_history, migrate_default_accelerator, save_config,
    save_history, to_json,
};
use super::model::{Config, Entry, IMAGES_DIR_NAME};
use super::policy::{delete, prune_collect, push_image, push_text, toggle_pin, touch};

// ─────────────────────────── 运行时状态 ───────────────────────────

/// 内存里的历史 + 配置，壳级单例，挂在 `AppState.clipboard`。
///
/// ## 为什么 `Mutex` 而不是 `RwLock`
///
/// 读远多于写（面板每次显示读一次，捕获线程 250 ms 轮询但**命中才写**），
/// 看上去该用 `RwLock`。但这里的读也是「整份序列化出去」——持锁时间与写相当，
/// `RwLock` 省不下什么，反而多一层读者/写者调度。`Mutex` 更简单。
///
/// ## 为什么落盘标记单独一个字段
///
/// 复制一次就写一次盘太浪费（一次拖动截图会连续产生多条）。用 `dirty` 标记 +
/// 定时刷盘：写内存时置 `true`，后台任务看到再落盘并清掉。
pub struct Store {
    inner: std::sync::Mutex<Inner>,
    /// `{dataRoot}/clipboard-images`。条目被淘汰时按它删盘上的 png（T-597）。
    /// `Store::empty()`（测试）没有数据目录，此时所有文件删除都跳过。
    images_dir: Option<PathBuf>,
}

struct Inner {
    entries: Vec<Entry>,
    config: Config,
    /// 有不落盘的改动。
    dirty: bool,
}

impl Store {
    /// 从磁盘加载。目录不存在时得到空历史 + 默认配置。
    ///
    /// 读盘时顺带跑一次历史默认键位迁移（T-409）：命中就当场写回并留痕，
    /// 否则 `clipboard:get-config` 返回的值与文件里的不一致（与 launcher 同形）。
    pub fn load(dir: &Path) -> Self {
        let mut config = load_config(dir);
        if migrate_default_accelerator(&mut config) {
            crate::log::log_from(
                "clipboard",
                &format!(
                    "默认键位迁移：历史默认 → {}（T-409 三处统一）",
                    config.accelerators.first().map(String::as_str).unwrap_or("?")
                ),
            );
            save_config(dir, &config);
        }
        Self {
            inner: std::sync::Mutex::new(Inner {
                entries: load_history(dir),
                config,
                dirty: false,
            }),
            images_dir: Some(dir.join(IMAGES_DIR_NAME)),
        }
    }

    /// 测试用：不碰磁盘。
    #[cfg(test)]
    pub fn empty() -> Self {
        Self {
            inner: std::sync::Mutex::new(Inner {
                entries: Vec::new(),
                config: Config::default(),
                dirty: false,
            }),
            images_dir: None,
        }
    }

    /// 锁中毒时的统一处理：直接 `unwrap_or_else(|e| e.into_inner())`。
    ///
    /// 历史列表中毒不该让整个面板失效 —— 里面是纯数据，没有任何「被破坏后
    /// 继续用会出错」的不变量。宁可带着可能不一致的状态继续，也不要让
    /// 用户按一下快捷键就整个壳崩掉。
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 快照：给 `clipboard:get-history` 用。
    pub fn snapshot(&self) -> Vec<Entry> {
        self.lock().entries.clone()
    }

    /// 快照的 JSON 形状：给推送通道用。
    pub fn snapshot_json(&self) -> JsonValue {
        to_json(&self.lock().entries)
    }

    pub fn config(&self) -> Config {
        self.lock().config.clone()
    }

    /// 加入一条文本（去重 + 淘汰）。返回是否存在变化。
    ///
    /// 「变化」的判据：内容与当前最新的那条相同即视为无变化 —— 轮询捕获时
    /// 同一份剪贴板内容会被反复读到，不能每次都当新条目去写盘、去推推送。
    pub fn push_text(&self, text: &str, id: String, now: i64) -> bool {
        // 空文本不记 —— 空剪贴板 / 只有图片时 `get_text()` 会回空串。
        if text.is_empty() {
            return false;
        }
        let removed = {
            let mut inner = self.lock();
            // 已经是最新那条，直接跳过。
            if let Some(first) = inner.entries.first() {
                if !first.is_image() && first.text == text {
                    return false;
                }
            }
            push_text(&mut inner.entries, text, now, id);
            let entries = std::mem::take(&mut inner.entries);
            let (kept, removed) = prune_collect(entries, &inner.config, now);
            inner.entries = kept;
            inner.dirty = true;
            removed
        };
        // 删盘在锁外做：IO 不该占着历史列表的锁。
        self.discard_files(&removed);
        true
    }

    /// 加入一条图片。
    pub fn push_image(&self, file: &str, width: u32, height: u32, id: String, now: i64) -> bool {
        let removed = {
            let mut inner = self.lock();
            if let Some(first) = inner.entries.first() {
                if first.is_image() && first.image_file.as_deref() == Some(file) {
                    return false;
                }
            }
            push_image(&mut inner.entries, file, width, height, now, id);
            let entries = std::mem::take(&mut inner.entries);
            let (kept, removed) = prune_collect(entries, &inner.config, now);
            inner.entries = kept;
            inner.dirty = true;
            removed
        };
        self.discard_files(&removed);
        true
    }

    /// `clipboard:copy`：标记「刚用过」并提到最前。返回条目本身（拿到才知道写文本还是写图片）。
    pub fn touch(&self, id: &str, now: i64) -> Option<Entry> {
        let mut inner = self.lock();
        if !touch(&mut inner.entries, id, now) {
            return None;
        }
        inner.dirty = true;
        inner.entries.first().cloned()
    }

    /// `clipboard:delete`：删单条，返回删除后的列表。
    pub fn delete(&self, id: &str) -> Vec<Entry> {
        let (entries, removed) = {
            let mut inner = self.lock();
            let before = inner.entries.iter().find(|e| e.id == id).cloned();
            if delete(&mut inner.entries, id) {
                inner.dirty = true;
            }
            (inner.entries.clone(), before)
        };
        if let Some(entry) = removed {
            self.discard_files(std::slice::from_ref(&entry));
        }
        entries
    }

    /// `clipboard:toggle-pin`。
    pub fn toggle_pin(&self, id: &str, now: i64) -> Vec<Entry> {
        let mut inner = self.lock();
        if toggle_pin(&mut inner.entries, id, now) {
            inner.dirty = true;
        }
        inner.entries.clone()
    }

    /// `clipboard:clear`：**全清，固定项也清**。
    ///
    /// 这里照旧实现 `clipboard-enhancer.ts:481-485`：`history = []`，不留固定项。
    /// 一开始我写的是「保留固定项」（更符合直觉），但那和旧实现行为不一致，
    /// 而渲染层的按钮文案是「清空历史」——用户点了就该真的清空。
    /// 两套壳行为不一样的话，同一个按钮在两个版本里结果不同，排查起来更费劲。
    pub fn clear(&self) -> Vec<Entry> {
        let removed = {
            let mut inner = self.lock();
            let removed = inner.entries.clone();
            inner.entries.clear();
            inner.dirty = true;
            removed
        };
        self.discard_files(&removed);
        Vec::new()
    }

    /// `clipboard:update-config`：合并 patch，并按新规则重新淘汰一次。
    ///
    /// 必须重算：用户把 `maxItems` 从 100 改成 20，得立刻见效，不能等他重启。
    pub fn update_config(&self, patch: &JsonValue, now: i64) -> Config {
        let (config, removed) = {
            let mut inner = self.lock();
            inner.config = apply_config_patch(&inner.config, patch);
            let entries = std::mem::take(&mut inner.entries);
            let (kept, removed) = prune_collect(entries, &inner.config, now);
            inner.entries = kept;
            inner.dirty = true;
            (inner.config.clone(), removed)
        };
        self.discard_files(&removed);
        config
    }

    /// 把被淘汰条目的图片文件从盘上删掉（T-597）。
    ///
    /// 只删图片条目；删不掉的**只计数不中断** —— 一张图被别的进程占着，
    /// 不该让一次复制或一次「删一条」整个失败。没有数据目录（单测）时直接跳过。
    fn discard_files(&self, removed: &[Entry]) {
        let Some(images_dir) = self.images_dir.as_deref() else {
            return;
        };
        let mut attempted = 0usize;
        let mut failed = 0usize;
        for entry in removed {
            if !entry.is_image() {
                continue;
            }
            let Some(file) = entry.image_file.as_deref() else {
                continue;
            };
            attempted += 1;
            if !crate::clipboard_image::remove_image_file(images_dir, file) {
                failed += 1;
            }
        }
        if failed > 0 {
            crate::log::log_from(
                "clipboard",
                &format!("图片条目已淘汰，但有 {failed}/{attempted} 个文件删不掉（T-597，已跳过）"),
            );
        }
    }

    /// 有待落盘的改动就写盘并清标记。返回是否真写了。
    pub fn flush(&self, dir: &Path) -> bool {
        let (entries, config) = {
            let mut inner = self.lock();
            if !inner.dirty {
                return false;
            }
            inner.dirty = false;
            (inner.entries.clone(), inner.config.clone())
        };
        save_history(dir, &entries);
        save_config(dir, &config);
        true
    }

    /// 配置是否启用（`enabled: false` 时捕获线程不采）。
    pub fn enabled(&self) -> bool {
        self.lock().config.enabled
    }
}
