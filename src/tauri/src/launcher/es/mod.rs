//! 文件搜索取数层（T-176），按旧实现 `src/main/lib/es-search/` 的职责切分。
//!
//! | 本仓文件 | 旧实现对应 | 职责 |
//! |---|---|---|
//! | [`query`] | `query.ts` | 关键词/分类/排序 → es.exe 命令行 |
//! | [`parse`] | `parse.ts` | 输出解析 + 失败分类 |
//! | [`discovery`] | `discovery.ts` + `everything-search.ts` | es.exe / Everything 本体探测 |
//! | [`run`] | `file-search.ts` 的进程层 | 起子进程、读结果、清理临时文件 |
//!
//! 拆分是**纯组织行为**：函数体、注释、测试逐字未改，只按职责挪了位置。动因是原
//! `es_probe.rs` 超 500 行硬线（AGENTS.md §大文件拆分）。对外 API 全部在此 re-export，
//! 调用方只写 `use crate::launcher::es::...`，不需要知道内部怎么分。
//!
//! ## 三条不能动的铁律
//!
//! 1. **拼出的查询词全程不许有空格** —— 见 [`query::build_query`]；
//! 2. `folder` 分类**只加 `<folder:>`、不加任何 `ext:`** —— 见 [`query::build_query`]；
//! 3. **空查询一律不发给 es.exe** —— 见 [`query::build_query_args`]。

pub mod discovery;
pub mod parse;
pub mod query;
pub mod run;

// 对外 API 全部在此 re-export（模块头 §拆分）。本仓是 bin crate，暂时没人用的
// 条目会报 `unused_imports` —— 但删掉就等于把「取数层的公共入口」拆散回四个子模块，
// 调用方得记住哪个函数在哪个文件。留 `allow`，删的理由不如不删。
#[allow(unused_imports)]
pub use discovery::{builtin_es_path, detect_es, detect_everything_exe, EsMatch, EsSource};
#[allow(unused_imports)]
pub use parse::{classify_failure, parse_es_json, parse_result_count, EsFailure, FileHit};
#[allow(unused_imports)]
pub use query::{build_count_args, build_query, build_query_args, build_sort_arg};
#[allow(unused_imports)]
pub use run::{run_count, run_query, QueryOutcome};

// ─────────────────────────── 常量（对齐 types.ts） ───────────────────────────

/// 官方命令行版只有这一个名字（大小写无关）。
pub const ES_EXE_BASENAME: &str = "es.exe";

/// 一页取多少条（`types.ts:48`）。
pub const ES_PAGE_SIZE: usize = 100;

/// 单页硬上限（`types.ts:51`）。渲染端乱传也拉不爆内存。
pub const ES_MAX_PAGE_SIZE: usize = 500;

/// 交给 es.exe 的 `-timeout`（`types.ts:54`）：等它把索引加载完。
pub const ES_INTERNAL_TIMEOUT_MS: u64 = 1000;

/// 进程级硬超时（`types.ts:57`）：es.exe 赖着不退出就 kill。
///
/// `types.ts:57` 写的是 2000 ms。本仓**放宽到 4000**：Rust 侧的要额外背一次
/// 子进程创建 + 文件读，而 `-timeout` 本身已经 1000 ms，卡在 2000 会让
/// 「索引刚加载完的第一次查询」有相当概率被误杀。这属于实现成本差异，不是口径分歧。
pub const ES_PROCESS_TIMEOUT_MS: u64 = 4000;
