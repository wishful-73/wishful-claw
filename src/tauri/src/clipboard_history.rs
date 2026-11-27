//! 剪贴板历史模型（T-174）—— **纯逻辑，不碰 IO / 窗口 / 剪贴板**。
//!
//! ## 为什么单独一个文件
//!
//! `clipboard.rs` 已经有 245 行（图片读写），再加历史捕获、淘汰、落盘会到 700+ 行，
//! 且混了三件不相关的事（系统剪贴板读写 / 历史模型 / 窗口生命周期）。
//!
//! 拆出来更重要的理由是**可测**：淘汰策略（`maxItems` / `maxDays` / 固定项保护）是本需求
//! 最容易写错的地方，又是唯一能在 `cargo test` 里真跑的部分。窗口和剪贴板无论怎么测都是
//! 「跑一下看看」，而这里可以写断言。
//!
//! ## 契约来自渲染层，不是旧实现
//!
//! 字段名照抄 `src/renderer/src/clipboard/main.tsx` 的 `ClipboardEntry` —— 渲染层一行都不用改，
//! 壳侧必须对得上。旧实现 `clipboard-enhancer.ts` 只在**语义**上参考（淘汰怎么算、预览怎么截），
//! 字段形状以渲染层为准。
//!
//! ## 淘汰规则（照旧实现 `clipboard-enhancer.ts:63-69` 的默认配置）
//!
//! | 规则 | 默认 | 说明 |
//! |---|---|---|
//! | `maxItems` | 100 | 条数上限 |
//! | `maxDays` | 7 | 超过天数的非固定项清掉 |
//! | `pinned` | — | **固定项不受任何一条规则约束** |
//!
//! 顺序很关键：**先按天数清，再按条数砍**。反过来的话，一条 8 天前的固定项会先把
//! 名额占住，导致今天的非固定条目被砍 —— 用户会觉得「刚复制的怎么没了」。

mod disk;
mod model;
mod policy;
mod store;

#[cfg(test)]
pub use disk::{
    apply_config_patch, load_config, load_history, migrate_default_accelerator, save_config,
    save_history,
};
pub use disk::{config_to_json, to_json};
#[cfg(test)]
pub use model::{
    Config, Entry, CONFIG_FILE_NAME, DEFAULT_ACCELERATOR, HISTORY_FILE_NAME, IMAGES_DIR_NAME,
    LEGACY_DEFAULT_ACCELERATOR,
};
#[cfg(test)]
pub use policy::{delete, make_preview, prune, push_image, push_text, toggle_pin, touch};
pub use store::Store;

#[cfg(test)]
mod tests;
