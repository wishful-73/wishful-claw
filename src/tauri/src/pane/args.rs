//! pane 通道的参数提取（T-239）。
//!
//! ## 几何参数缺一个就报错
//!
//! [`bounds_of`] 不允许「缺的当 0」。静默用 0 建出来的面板是
//! 「看不见但真的在跑」—— 排查时最难定位的那种。

use rmpv::Value as MpValue;

use super::registry::is_valid_pane_id;

pub(super) fn str_arg(args: &MpValue, key: &str) -> Option<String> {
    args.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .and_then(|(_, v)| v.as_str())
        .map(|s| s.to_string())
}

pub(super) fn num_arg(args: &MpValue, key: &str) -> Option<f64> {
    let value = args
        .as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)?;
    value.as_f64().or_else(|| value.as_i64().map(|n| n as f64))
}

pub(super) fn bool_arg(args: &MpValue, key: &str) -> Option<bool> {
    args.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .and_then(|(_, v)| v.as_bool())
}

/// 四个几何参数一次取齐。缺一个就报错而不是默认成 0 ——
/// 静默用 0 建出来的面板是「看不见但真的在跑」，排查时最难定位。
pub(super) fn bounds_of(args: &MpValue) -> Result<(f64, f64, f64, f64), String> {
    let pick = |key: &str| num_arg(args, key).ok_or_else(|| format!("pane 参数缺 {key}"));
    Ok((pick("x")?, pick("y")?, pick("width")?, pick("height")?))
}

pub(super) fn id_of(args: &MpValue) -> Result<String, String> {
    let id = str_arg(args, "id").ok_or("pane 参数缺 id")?;
    if !is_valid_pane_id(&id) {
        return Err(format!("pane id 非法: {id}"));
    }
    Ok(id)
}

/// 读嵌套对象里的数字：`browser:set-device` 的 `custom: { width, height }`。
pub(super) fn nested_num_arg(args: &MpValue, outer: &str, key: &str) -> Option<f64> {
    args.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(outer))?
        .1
        .as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))?
        .1
        .as_f64()
}
