//! sidecar 的**帧编解码**（T-150）。
//!
//! 帧 = `[4 字节大端 u32 长度][MessagePack payload]`，与 worker 那条命名管道同构。
//!
//! ## 为什么单独一个文件
//!
//! 这一层是纯函数、零 IO 语义，也是最容易做单测的部分（`sidecar/tests.rs` 里
//! 绝大多数用例都冲着它）。混在进程生命周期代码里，改一个编码函数要翻 900 行。
//!
//! ⚠️ 帧头是**大端**。改成本机会让所有回包解不出来，而且不报错 ——
//! 症状是「sidecar 起来了但什么都不回」。

pub(super) use rmpv::Value as MpValue;
use tokio::io::AsyncReadExt;

pub(super) const FRAME_HEADER_BYTES: usize = 4;
pub(super) const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

// ───────────────────────────── 帧编解码 ─────────────────────────────

pub(super) fn frame(body: Vec<u8>) -> Result<Vec<u8>, String> {
    if body.len() > MAX_FRAME_BYTES {
        return Err(format!(
            "sidecar 帧过大：{} 字节（上限 {}）",
            body.len(),
            MAX_FRAME_BYTES
        ));
    }
    let len = body.len() as u32;
    let mut out = Vec::with_capacity(FRAME_HEADER_BYTES + body.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

pub(super) fn encode_map_value(value: MpValue) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    rmpv::encode::write_value(&mut body, &value).map_err(|e| format!("MessagePack 编码失败: {e}"))?;
    frame(body)
}

pub(super) fn encode_hello(token: &str) -> Result<Vec<u8>, String> {
    encode_map_value(MpValue::Map(vec![
        (MpValue::from("kind"), MpValue::from("hello")),
        (MpValue::from("token"), MpValue::from(token)),
    ]))
}

pub(super) fn encode_invoke(id: u64, method: &str, params: MpValue) -> Result<Vec<u8>, String> {
    encode_map_value(MpValue::Map(vec![
        (MpValue::from("kind"), MpValue::from("invoke")),
        (MpValue::from("id"), MpValue::from(id)),
        (MpValue::from("method"), MpValue::from(method)),
        (MpValue::from("params"), params),
    ]))
}

/// 回 sidecar 的 `call-result`。`result` 为 `Err` 时带 error 字段。
pub(super) fn encode_call_result(id: u64, result: Result<MpValue, String>) -> MpValue {
    let mut entries = vec![
        (MpValue::from("kind"), MpValue::from("call-result")),
        (MpValue::from("id"), MpValue::from(id)),
    ];
    match result {
        Ok(value) => {
            entries.push((MpValue::from("ok"), MpValue::from(true)));
            entries.push((MpValue::from("result"), value));
        }
        Err(error) => {
            entries.push((MpValue::from("ok"), MpValue::from(false)));
            entries.push((MpValue::from("error"), MpValue::from(error)));
        }
    }
    MpValue::Map(entries)
}

pub(super) fn mp_get<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

pub(super) fn mp_str(value: &MpValue, key: &str) -> Option<String> {
    mp_get(value, key).and_then(|v| v.as_str()).map(str::to_string)
}

pub(super) fn mp_u64(value: &MpValue, key: &str) -> Option<u64> {
    mp_get(value, key).and_then(|v| v.as_u64())
}

pub(super) fn mp_bool(value: &MpValue, key: &str) -> Option<bool> {
    mp_get(value, key).and_then(|v| v.as_bool())
}

/// 读一帧。`Ok(None)` 表示对端正常关闭（EOF）。
pub(super) async fn read_frame<R: AsyncReadExt + Unpin>(reader: &mut R) -> Result<Option<MpValue>, String> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(format!("读 sidecar 帧头失败: {error}")),
    }

    let len = u32::from_be_bytes(header) as usize;
    if len == 0 {
        return Err("sidecar 帧长度为 0".to_string());
    }
    if len > MAX_FRAME_BYTES {
        return Err(format!("sidecar 帧过大：{len} 字节"));
    }

    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("读 sidecar 帧体失败（{len} 字节）: {e}"))?;

    rmpv::decode::read_value(&mut &body[..])
        .map(Some)
        .map_err(|e| format!("MessagePack 解码失败: {e}"))
}
