//! MessagePack 帧的**只读窥探**：不建树、不复制内容，只推游标（T-050）。
//!
//! 从 `worker.rs` 拆出（T-239）。为什么单独成模块：这三个函数**没有任何状态** ——
//! 入参一个 `&[u8]`、出参是一个游标位置，跟连接生命周期完全无关。放在 `worker.rs`
//! 里时它们跟读循环的缓冲区偏移处理混在一屏，改一处要通读两百多行。
//!
//! `peek_event_name` 是热路径：`agent/stream` 帧可以到十几 MB（会话里有历史截图时），
//! 靠它认出事件名后直接转原始字节，省掉一整趟 `read_value` + `write_value`。

/// 轻量窥探帧顶层的 `event` 字段，不解整棵树（T-050）。
///
/// 返回 `(事件名, 原始字节)`。`agent/stream` 命中时上层直接转原始字节，
/// 省掉一整趟 `read_value` + `write_value`。
///
/// 为什么这里手写解析而不复用 `rmpv::decode`：`rmpv::decode::read_value` 不提供
/// 「跳过值」的游标 API，要拿某个键就得把整棵树建出来 —— 正是要避免的那件事。
/// 这里只需要读 map 头 + 逐个键（`event` 永远是短字符串），遇到不需要的值就跳。
pub(super) fn peek_event_name(body: &[u8]) -> Option<(String, &[u8])> {
    let mut cursor = 0usize;

    // map 头
    let marker = *body.get(cursor)?;
    cursor += 1;
    let len = match marker {
        0x80..=0x8f => (marker & 0x0f) as usize,
        0xde => {
            // map16
            let hi = *body.get(cursor)? as usize;
            let lo = *body.get(cursor + 1)? as usize;
            cursor += 2;
            (hi << 8) | lo
        }
        _ => return None,
    };

    for _ in 0..len {
        // 键
        let (key, next) = read_str(body, cursor)?;
        cursor = next;

        if key == "event" {
            let (name, _) = read_str(body, cursor)?;
            // 拿到事件名就够，后面的值不用跳 —— 直接把整帧原样交出去。
            return Some((name, body));
        }

        // 其他键：跳过一个值
        cursor = skip_value(body, cursor)?;
    }

    None
}

/// 读一个 MessagePack 字符串，返回 `(内容, 下一个位置)`。
pub(super) fn read_str(body: &[u8], cursor: usize) -> Option<(String, usize)> {
    let marker = *body.get(cursor)?;
    let (len, header) = match marker {
        0xa0..=0xbf => ((marker & 0x1f) as usize, 1),
        0xd9 => (*body.get(cursor + 1)? as usize, 2),
        0xda => {
            let hi = *body.get(cursor + 1)? as usize;
            let lo = *body.get(cursor + 2)? as usize;
            ((hi << 8) | lo, 3)
        }
        _ => return None,
    };
    let start = cursor + header;
    let bytes = body.get(start..start + len)?;
    Some((String::from_utf8_lossy(bytes).into_owned(), start + len))
}

/// 跳过一个 MessagePack 值，返回下一个位置。不建树、不复制内容。
pub(super) fn skip_value(body: &[u8], cursor: usize) -> Option<usize> {
    let marker = *body.get(cursor)?;
    Some(match marker {
        // fixint / nil / bool
        0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => cursor + 1,
        // fixstr
        0xa0..=0xbf => cursor + 1 + (marker & 0x1f) as usize,
        // fixarray / fixmap：递归跳
        0x90..=0x9f => {
            let mut pos = cursor + 1;
            for _ in 0..(marker & 0x0f) {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0x80..=0x8f => {
            let mut pos = cursor + 1;
            for _ in 0..(marker & 0x0f) {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        // bin / str
        0xc4 => cursor + 2 + *body.get(cursor + 1)? as usize,
        0xc5 => cursor + 3 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xc6 => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 5 + n
        }
        0xd9 => cursor + 2 + *body.get(cursor + 1)? as usize,
        0xda => cursor + 3 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xdb => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 5 + n
        }
        // array / map 的 16 / 32 位长度
        0xdc => {
            let n = u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize;
            let mut pos = cursor + 3;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xdd => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            let mut pos = cursor + 5;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xde => {
            let n = u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize;
            let mut pos = cursor + 3;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        0xdf => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            let mut pos = cursor + 5;
            for _ in 0..n {
                pos = skip_value(body, pos)?;
                pos = skip_value(body, pos)?;
            }
            pos
        }
        // 定长整数 / 浮点
        0xcc | 0xd0 => cursor + 2,
        0xcd | 0xd1 => cursor + 3,
        0xce | 0xd2 | 0xca => cursor + 5,
        0xcf | 0xd3 | 0xcb => cursor + 9,
        // ext
        0xd4 => cursor + 3,
        0xd5 => cursor + 4,
        0xd6 => cursor + 6,
        0xd7 => cursor + 10,
        0xd8 => cursor + 18,
        0xc7 => cursor + 3 + *body.get(cursor + 1)? as usize,
        0xc8 => cursor + 4 + u16::from_be_bytes([*body.get(cursor + 1)?, *body.get(cursor + 2)?]) as usize,
        0xc9 => {
            let n = u32::from_be_bytes([
                *body.get(cursor + 1)?,
                *body.get(cursor + 2)?,
                *body.get(cursor + 3)?,
                *body.get(cursor + 4)?,
            ]) as usize;
            cursor + 6 + n
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests;
