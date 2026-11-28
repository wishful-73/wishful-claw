//! `.blockmap`：差分更新的块表 —— S-365 的消费端、S-364 的格式。
//!
//! ## 它解决什么
//!
//! 2.0.7 → 2.0.8 这种升级，两个安装包有九成内容是一样的。全量下载等于把
//! 已经躺在用户磁盘上的 37 MB 再传一遍。块表让我们能说清「哪几段变了」，
//! 只请求那几段。
//!
//! ## 契约：与 `scripts/lib/blockmap.mjs` 逐字节一致
//!
//! 这是本文件最重要的一句话。生成端在 Node 里跑，消费端在这里跑，两边是
//! **同一套算法的两个实现**：
//!
//! | 参数 | 值 | 为什么是这个数 |
//! |---|---|---|
//! | 窗口 `WINDOW` | 48 | 不能是 32 的倍数 —— `rotate_left(32 % 32)` 是恒等，哈希就废了 |
//! | 最小块 | 8 KiB | 再小就是碎块，块表比包还大 |
//! | 平均块 | 16 KiB | 掩码 `0x3FFF`，决定切点密度 |
//! | 最大块 | 32 KiB | 强制上界，防极端数据产出一个巨型块 |
//! | 表种子 | `0x9E37_79B9` | xorshift32 起点 |
//! | 每块摘要 | SHA-256 → base64 | 比对依据 |
//!
//! **漂移不会报错**：如果两边算法对不上，客户端算出的旧块 checksum 一个都匹配不上，
//! 于是「所有块都缺失」→ 下满全量。用户看到的是「下载中」，我们看到的是
//! 「更新能用」。所以 `tests/blockmap` 与这里共用一份 fixture
//! （`testdata/blockmap-fixture.bin`），各自跑出摘要再比对，不一致就红。
//!
//! ## 为什么自己写 buzhash 而不是照抄 electron-builder 的 Rabin
//!
//! 切壳时 `electron-builder`（连同 `app-builder-lib`）整棵树都删了，原实现已不在仓里；
//! 而且我们两端都是自己写，契约只需自洽。u32 滚动异或的好处是 JS 与 Rust 都不涉及
//! 64 位溢出语义差异 —— 那正是「看起来一样、结果差一个块」的高发地带。

use std::collections::HashMap;
use std::io::Read;

use base64::Engine as _;
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};

/// 滚动窗口字节数。**不能是 32 的倍数**（见模块文档）。
pub const WINDOW: usize = 48;

/// 最小块：小于它的切点一律不收。
pub const MIN_BLOCK: usize = 8 * 1024;

/// 平均块：决定切点密度。
pub const AVG_BLOCK: usize = 16 * 1024;

/// 最大块：到这个尺寸强制切。
pub const MAX_BLOCK: usize = 32 * 1024;

const MASK: u32 = (AVG_BLOCK - 1) as u32;
const TABLE_SEED: u32 = 0x9e37_79b9;
const OUT_SHIFT: u32 = (WINDOW % 32) as u32;

/// 生成端产出的块表（单文件条目，`offset` 恒为 0）。
#[derive(Debug, Clone, Default)]
pub struct BlockMap {
    /// 每块的 SHA-256（base64），与 `sizes` 一一对应。
    pub checksums: Vec<String>,
    /// 每块的字节数。
    pub sizes: Vec<u64>,
}

impl BlockMap {
    /// 总字节数 —— 用来核对「拼出来的包」是否与清单里的 `size` 一致。
    pub fn total_size(&self) -> u64 {
        self.sizes.iter().sum()
    }
}

/// buzhash 的 256 项随机表，xorshift32 确定性生成。
///
/// 不把 256 个常量抄进代码：抄的话要维护两份（JS 一份、这里一份），
/// 而「改一边忘一边」的后果是静默全量下载，不是编译错误。
pub fn create_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut x = TABLE_SEED;

    for slot in table.iter_mut() {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        *slot = x;
    }

    table
}

/// 内容定义分块：返回每块的字节数，总和等于 `buffer.len()`。
///
/// 切点由内容决定，所以改动只会影响它附近 —— 后面的字节重新对齐到同样的切点，
/// 这正是差分能省流量的前提。
pub fn split_sizes(buffer: &[u8], table: &[u32; 256]) -> Vec<usize> {
    let mut sizes = Vec::new();
    let total = buffer.len();
    let mut start = 0usize;
    let mut hash: u32 = 0;

    for i in 0..total {
        hash = hash.rotate_left(1) ^ table[buffer[i] as usize];

        // 窗口必须**属于当前块**才移出。跨块边界仍参与哈希会让重置后的 hash
        // 带上一块的残留，切点分布就毁了。
        if i >= start + WINDOW {
            hash ^= table[buffer[i - WINDOW] as usize].rotate_left(OUT_SHIFT);
        }

        let size = i - start + 1;
        if size >= MAX_BLOCK || (size >= MIN_BLOCK && (hash & MASK) == 0) {
            sizes.push(size);
            start = i + 1;
            hash = 0;
        }
    }

    // 尾块可以小于 MIN_BLOCK —— 文件末尾没有「再等等」的余地。
    if start < total {
        sizes.push(total - start);
    }

    sizes
}

/// 单块摘要。与生成端同为 `base64(sha256(chunk))`。
pub fn block_checksum(chunk: &[u8]) -> String {
    let digest = Sha256::digest(chunk);
    base64::engine::general_purpose::STANDARD.encode(digest)
}

/// 给一个本地文件建「块摘要 → 位置」索引，供差分时按新块表查找可复用的块。
///
/// 用**内容**分块（同一套 CDC），而不是「按新块表的大小硬切旧文件」：
/// 后者在内容变动后切点全错位，索引命中率会掉到接近零。
pub fn index_blocks(buffer: &[u8], table: &[u32; 256]) -> HashMap<String, (usize, usize)> {
    let sizes = split_sizes(buffer, table);
    let mut index = HashMap::with_capacity(sizes.len());
    let mut offset = 0usize;

    for size in sizes {
        let end = (offset + size).min(buffer.len());
        index.insert(block_checksum(&buffer[offset..end]), (offset, size));
        offset = end;
    }

    index
}

/// 差分的单个动作：要么从旧包拷一段，要么从服务器下一次。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockOp {
    /// 从本地旧包的 `source` 处拷 `size` 字节到目标 `target` 处。
    Copy { target: u64, source: u64, size: u64 },
    /// 从服务器下 `size` 字节，写到目标 `target` 处。相邻的下行区间已合并。
    Fetch { target: u64, size: u64 },
}

/// 把「新块表 + 旧包索引」翻译成一串动作。
///
/// 合并相邻 `Fetch` 是必要的：不合并的话，一个块一个 Range 请求，1850 块就是
/// 1850 次往返，光延迟就把省下的流量赔回去。
///
/// 块大小也必须对得上（不只是 checksum）：同样内容但块长不同理论上不会出现
/// （同一算法对同一内容切片必然一致），但真出现了就是拼出个坏包 —— 宁可当缺失。
pub fn plan_transfer(
    block_map: &BlockMap,
    old_index: &HashMap<String, (usize, usize)>,
) -> Vec<BlockOp> {
    let mut ops: Vec<BlockOp> = Vec::new();
    let mut target = 0u64;

    for (index, checksum) in block_map.checksums.iter().enumerate() {
        let size = block_map.sizes[index];

        let reusable = old_index
            .get(checksum)
            .copied()
            .filter(|(_, old_size)| *old_size as u64 == size);

        match reusable {
            Some((source, _)) => {
                ops.push(BlockOp::Copy {
                    target,
                    source: source as u64,
                    size,
                });
            }
            None => {
                // 紧挨着上一个下行区间就并进去，否则新开一段。
                let merged = match ops.last_mut() {
                    Some(BlockOp::Fetch {
                        target: last_target,
                        size: last_size,
                    }) if *last_target + *last_size == target => {
                        *last_size += size;
                        true
                    }
                    _ => false,
                };

                if !merged {
                    ops.push(BlockOp::Fetch { target, size });
                }
            }
        }

        target += size;
    }

    ops
}

/// 解析 `.blockmap` 字节（gzip → JSON），取第一个文件条目。
///
/// 失败一律返回给人看的字符串：这条路径上的错误最终会变成更新失败提示，
/// 用户看到的应该是「块表读不了」，不是 `serde_json` 的行列号。
pub fn parse(compressed: &[u8]) -> Result<BlockMap, String> {
    let mut json = Vec::new();
    GzDecoder::new(compressed)
        .read_to_end(&mut json)
        .map_err(|err| format!("块表解压失败：{err}"))?;

    let root: serde_json::Value =
        serde_json::from_slice(&json).map_err(|err| format!("块表不是合法 JSON：{err}"))?;

    let version = root.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if version != "2" {
        return Err(format!("块表版本不认识：{version:?}（只支持 \"2\"）"));
    }

    let file = root
        .get("files")
        .and_then(|v| v.as_array())
        .and_then(|files| files.first())
        .ok_or_else(|| "块表里没有 files[0]".to_string())?;

    let checksums: Vec<String> = file
        .get("checksums")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let sizes: Vec<u64> = file
        .get("sizes")
        .and_then(|v| v.as_array())
        .map(|items| items.iter().filter_map(|item| item.as_u64()).collect())
        .unwrap_or_default();

    if checksums.is_empty() || checksums.len() != sizes.len() {
        return Err(format!(
            "块表自相矛盾：{} 个 checksum 对 {} 个 size",
            checksums.len(),
            sizes.len()
        ));
    }

    Ok(BlockMap { checksums, sizes })
}

#[cfg(test)]
#[path = "blockmap_tests.rs"]
mod tests;
