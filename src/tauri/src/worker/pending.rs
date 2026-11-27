//! 在途请求表与断连收尾（T-254 从 `worker.rs` 拆出）。
//!
//! ## 为什么这张表要单独一个文件
//!
//! 它有两件容易写错的事，都值得有自己的注释和测试：
//!
//! 1. **请求方插条目的时机**。插早了（连接还没拿到）会和旧连接的收尾撞车 ——
//!    旧 `read_loop` 退出时会把表里剩下的全部叫醒，那条刚插进去的请求
//!    就会被"连坐"失败。所以 `request()` 必须**先确保连接、再插表**。
//! 2. **表必须是每连接一份**。共用一张表时，新旧两个读循环会互相 drain
//!    对方在途的请求，重连之后的请求会随机报「worker 通道断开」。
//!
//! 这两条都不是猜的，是 T-253/T-254 实施时逐条推过去的（见 `docs/plans/t3-iter-3/requirements/T-253.md`）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rmpv::Value;

use super::{log_line, EventSink};

/// 等响应的一方：读线程解出回包就 send 唤醒。
pub(super) type PendingMap = HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, String>>>;

/// worker 断连后的收尾：唤醒在途请求 + 广播 `sidecar:lifecycle`。
///
/// ## 为什么两件事都必须做
///
/// **① 在途请求不唤醒，界面就会「点什么都没反应，三分钟后一起报错」。**
/// `request()` 只靠 `oneshot` 或自身超时叫醒，而 `DEFAULT_TIMEOUT` 是 180 秒。
/// 读循环一断，那些 `tx` 就再也没人会 send —— 每条请求都得自己耗满超时。
///
/// **② 不广播 `sidecar:lifecycle`，右侧的 spinner 会永远转下去。**
/// 渲染端 `App.tsx` 才会调 `abortOrphanedSubAgents()` 把还挂着「工作中」的
/// 子 agent 收敛为 aborted（旧实现 S-191 的口径）。
///
/// 而这条路在 T-253 之前**从来没通过**：`events.rs` 的 `MESSAGEPACK_EVENTS`
/// 名单里有 `sidecar:lifecycle`，渲染层两处都在订阅，壳侧却**没有任何一处
/// emit 过它**。名单里挂着但没有发送方，比没列进去更坏 ——
/// 它让人以为这条链是通的。
///
/// 走 `sink` 而不是直接 `app.emit`：命名规则（`:msgpack` 后缀）和
/// `{__mpBin}` 包装都在 `boot_worker` 的 sink 里，绕过去等于再实现一遍，
/// 迟早会漏掉一处。
pub(super) fn notify_disconnected(pending: &Arc<Mutex<PendingMap>>, sink: &EventSink) {
    let waiting: Vec<_> = match pending.lock() {
        Ok(mut p) => p.drain().map(|(_, tx)| tx).collect(),
        // 表被毒化说明之前有线程 panic 在锁里。此时没人还指望被唤醒，
        // 记一条日志就够，不要在这里再 panic 一次。
        Err(_) => {
            log_line("pending 表已毒化，在途请求无法唤醒");
            Vec::new()
        }
    };
    let count = waiting.len();
    for tx in waiting {
        let _ = tx.send(Err("worker 通道断开".to_string()));
    }

    let payload = Value::Map(vec![(
        Value::from("params"),
        Value::Map(vec![(Value::from("state"), Value::from("disconnected"))]),
    )]);
    sink("sidecar/lifecycle".to_string(), payload, &[]);

    log_line(&format!(
        "worker 断连：在途请求 {count} 条已失败，已广播 sidecar:lifecycle=disconnected"
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 收下来的事件：(事件名, params.state)。
    type Seen = Arc<Mutex<Vec<(String, String)>>>;

    fn recording_sink() -> (EventSink, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let seen_for_sink = Arc::clone(&seen);
        let sink: EventSink = Arc::new(move |event: String, frame: Value, _raw: &[u8]| {
            // 只关心 `params.state`，其它事件不参与断言。
            let state = match &frame {
                Value::Map(entries) => entries
                    .iter()
                    .find(|(k, _)| k.as_str() == Some("params"))
                    .and_then(|(_, params)| match params {
                        Value::Map(p) => p
                            .iter()
                            .find(|(k, _)| k.as_str() == Some("state"))
                            .and_then(|(_, v)| v.as_str().map(|s| s.to_string())),
                        _ => None,
                    })
                    .unwrap_or_default(),
                _ => String::new(),
            };
            if let Ok(mut list) = seen_for_sink.lock() {
                list.push((event, state));
            }
        });
        (sink, seen)
    }

    /// **断连必须广播 `sidecar:lifecycle=disconnected`。**
    ///
    /// 这条链在本仓曾经是断的：`events.rs` 的白名单里有这个事件，渲染层
    /// `App.tsx` / `agent-bridge.ts` 两处都在订阅，壳侧却一处都没发过。
    /// 后果是 worker 一断，右侧面板的子 agent 卡片永远停在「工作中」。
    ///
    /// 判据不能只测「函数没 panic」—— 名字写错、state 写错都会「成功返回但没人认」。
    #[test]
    fn disconnect_broadcasts_lifecycle_event() {
        let (sink, seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        notify_disconnected(&pending, &sink);

        let list = seen.lock().expect("seen 不该被毒化").clone();
        assert_eq!(list.len(), 1, "断连只该广播一条事件，实际 {list:?}");
        assert_eq!(
            list[0].0, "sidecar/lifecycle",
            "事件名必须是 worker 侧的 `/` 形式，交给 sink 后才会变成 `sidecar:lifecycle:msgpack`"
        );
        assert_eq!(
            list[0].1, "disconnected",
            "state 必须是 disconnected —— 渲染端只认这个字面量"
        );
    }

    /// **断连必须唤醒所有在途请求，否则每条都要空耗 180 秒超时。**
    ///
    /// `request()` 的默认超时是 `DEFAULT_TIMEOUT`（180 秒）。读循环一断，
    /// 挂在 `PendingMap` 里的 `tx` 再也没人会 send —— 用户看到的是
    /// 「点什么都没反应，三分钟之后一起报错」。旧实现 `closeWorker()`
    /// 干的就是这件事（`for (const pending of this.pending.values()) reject`）。
    #[test]
    fn disconnect_fails_all_in_flight_requests() {
        let (sink, _seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        let mut receivers = Vec::new();
        {
            let mut map = pending.lock().expect("pending 不该被毒化");
            for id in 1..=3u64 {
                let (tx, rx) = tokio::sync::oneshot::channel();
                map.insert(id, tx);
                receivers.push(rx);
            }
        }

        notify_disconnected(&pending, &sink);

        assert!(
            pending.lock().expect("pending 不该被毒化").is_empty(),
            "在途表必须清空，否则泄漏的 tx 会一直占着内存"
        );
        for (i, rx) in receivers.into_iter().enumerate() {
            // `blocking_recv` 返回 `Result<Result<Value, String>, RecvError>`：
            // 外层是「通道还在不在」，内层才是我们发过去的 `Err("worker 通道断开")`。
            let got = rx.blocking_recv();
            assert!(
                matches!(got, Ok(Err(_))),
                "第 {} 条在途请求必须被唤醒成 Err，实际 {got:?}",
                i + 1
            );
        }
    }

    /// 断连时表本来就是空的，也必须广播 —— 壳空闲时 worker 崩掉同样要让界面知道。
    #[test]
    fn disconnect_broadcasts_even_with_no_in_flight() {
        let (sink, seen) = recording_sink();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        notify_disconnected(&pending, &sink);

        assert_eq!(
            seen.lock().expect("seen 不该被毒化").len(),
            1,
            "没有在途请求不代表界面不需要知道 worker 断了"
        );
    }
}
