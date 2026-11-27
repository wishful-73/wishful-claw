//! 每日记忆整理调度器（`memory-organization:*`，T-082）。
//!
//! ## 为什么需要这个模块
//!
//! Electron 侧这套是「主进程算时间、渲染层干活」的两段式：
//!
//! - 主进程 `src/main/ipc/memory-organization-scheduler.ts` 只负责**决定什么时候该跑**，
//!   到点往渲染层推 `memory-organization:run`；
//! - 渲染层 `memory-organization.ts` 收事件后自己跑引擎（选 provider、整理
//!   MEMORY.md、写报告与水位线）。
//!
//! Tauri 壳此前**只抄了事件名单**（`events.rs:88` 把 `memory-organization:run`
//! 列进了 `MESSAGEPACK_EVENTS`），**没有任何代码去发这个事件**。那份名单只决定
//! 「发出去的 payload 用什么编码」，它本身不产生事件。
//!
//! 后果有两个，都不会报错：
//!
//! 1. 到了设定时间什么都不发生 —— 记忆整理永远不会自动跑；
//! 2. 渲染层改设置时调 `memory-organization:settings-changed`
//!    （`App.tsx:182` ← `notifyMemoryOrganizationSettingsChanged`），
//!    这条通道壳里也没接，落进 `bridge::guess_worker_method` 被猜成
//!    `memory-organization/settings-changed` 发给 worker，worker 零注册 ——
//!    前端 `catch` 掉，静默。
//!
//! ## 语义照抄旧实现，不重新设计
//!
//! | 项 | 值 | 出处 |
//! |---|---|---|
//! | 启动检查延迟 | 60 s | `STARTUP_DELAY_MS` |
//! | 启动模式节流 | 20 h | `STARTUP_THROTTLE_MS` |
//! | 设置键 | `wishfulclaw-settings` | 渲染层 `settings-store.ts:458` |
//! | 水位线键 | `memoryOrganizationLastRunAt` | `memory-organization/state.ts:3` |
//! | 默认值 | 启用 / `nightly` / `00:00` | `readOrganizationSettings` |
//!
//! ⚠️ **设置键不是** `src/main/lib/settings-store.ts:8` 那个 `SETTINGS_STORAGE_KEY`
//! （`'wishful-claw-settings'`，带连字符）。旧实现调度器自己写死了
//! `'wishfulclaw-settings'`，跟渲染层 persist 的 name 一致。两个常量同名不同值，
//! 抄错一个就变成「永远读到默认值」—— 设置在界面上改，调度器完全无感。
//!
//! ## 与旧实现的两处刻意差异
//!
//! 1. **只有一条 poll 路径，周期 30 s**。旧实现是「一次性定时器 + 5 分钟 tick 兜底」
//!    双路径，两条各自有边界 bug：tick 路径跨午夜时 `target <= now` 判不出来，
//!    所以默认的 00:00 只能靠一次性定时器，定时器一漏就整天不跑。
//! 2. **决策全部抽成纯函数**：`parse_settings` / `should_fire_startup` /
//!    `crossed_target` 不读时钟、不碰全局、不发事件，单测能直接喂边界值。
//!
//! 另外 `parse_hhmm` 比旧实现的正则多做了范围校验：`"99:99"` 在旧实现能过正则，
//! 然后 `setHours(99, 99)` 滚到四天后 —— 这里当无效值回落 `00:00`。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value as JsonValue};

use crate::bridge::read_settings_map;
use crate::log;

/// 渲染层 Zustand persist 的 name（`settings-store.ts:458`）。
///
/// 注意与 `src/main/lib/settings-store.ts:8` 的 `SETTINGS_STORAGE_KEY`
/// （`'wishful-claw-settings'`）**不是同一个值**，不要混用。
const SETTINGS_STORAGE_KEY: &str = "wishfulclaw-settings";

/// 渲染层每次跑完通过 `config:set` 写回的「上次跑完的时间」（毫秒）。
const WATERMARK_CONFIG_KEY: &str = "memoryOrganizationLastRunAt";

const RUN_CHANNEL: &str = "memory-organization:run";

/// 启动后多久做第一次检查（给渲染层留出加载设置的时间）。
const STARTUP_DELAY: Duration = Duration::from_secs(60);
/// 启动模式的节流窗口：20 小时内跑过就不再跑。
const STARTUP_THROTTLE: Duration = Duration::from_secs(20 * 60 * 60);
/// 主循环轮询周期。比旧实现的 5 分钟 tick 细，一条路径取代「定时器 + 兜底」两条。
const POLL_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Schedule {
    Nightly,
    Startup,
}

/// 调度器真正关心的三个字段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrgSettings {
    pub enabled: bool,
    pub schedule: Schedule,
    /// 目标时刻换算成「当天第几分钟」，`0..1440`。
    pub nightly_minute: i64,
}

impl Default for OrgSettings {
    fn default() -> Self {
        // 与渲染层默认值一致：启用、每日 00:00。
        Self {
            enabled: true,
            schedule: Schedule::Nightly,
            nightly_minute: 0,
        }
    }
}

/// 本地墙钟的一个快照，只保留调度要用的部分。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalStamp {
    pub year: u16,
    pub month: u16,
    pub day: u16,
    pub minute_of_day: i64,
}

/// 从持久化的 `{ state, version }` 里取调度设置。
///
/// 入参是 `read_settings_map` 里 `wishfulclaw-settings` 那一项，可能就是 `null`
/// （用户从没改过设置）—— 此时走默认值，与旧实现 `persisted?.state ?? {}` 等价。
///
/// 三个字段各自的兜底规则照抄旧实现：
/// - `memoryOrganizationEnabled`：`!== false` —— 只有显式 `false` 才算关；
/// - `memoryOrganizationSchedule`：只有 `'startup'` 走启动模式，其余一律 `nightly`；
/// - `memoryOrganizationNightlyTime`：必须形如 `HH:MM`，否则 `'00:00'`。
pub fn parse_settings(persisted: Option<&JsonValue>) -> OrgSettings {
    let state = persisted
        .and_then(|value| value.get("state"))
        .and_then(|value| value.as_object());

    let Some(state) = state else {
        return OrgSettings::default();
    };

    let enabled = !matches!(
        state.get("memoryOrganizationEnabled"),
        Some(JsonValue::Bool(false))
    );

    let schedule = match state
        .get("memoryOrganizationSchedule")
        .and_then(|v| v.as_str())
    {
        Some("startup") => Schedule::Startup,
        _ => Schedule::Nightly,
    };

    let nightly_minute = state
        .get("memoryOrganizationNightlyTime")
        .and_then(|v| v.as_str())
        .and_then(parse_hhmm)
        .unwrap_or(0);

    OrgSettings {
        enabled,
        schedule,
        nightly_minute,
    }
}

/// `"HH:MM"` → 当天第几分钟。
fn parse_hhmm(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return None;
    }
    let hour: i64 = text.get(0..2)?.parse().ok()?;
    let minute: i64 = text.get(3..5)?.parse().ok()?;
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) {
        return None;
    }
    Some(hour * 60 + minute)
}

/// 启动模式该不该现在跑。
///
/// 对应旧实现 `runStartupCheck`：先看 `enabled`，再看 `schedule`，
/// 最后看距离上次跑是否已过节流窗口。
pub fn should_fire_startup(settings: &OrgSettings, last_run_ms: i64, now_ms: i64) -> bool {
    if !settings.enabled || settings.schedule != Schedule::Startup {
        return false;
    }
    // ⚠️ 这里**必须先用 `.max(0)` 夹住**，不能只靠 `saturating_sub` 再 `as u64`：
    // `i64::saturating_sub` 只在 i64 边界饱和，`-3_600_000` 是合法 i64，
    // 转成 u64 会变成 18_446_744_073_709_551_616 这种天文数字，判据直接反转成
    // 「该跑」。2026-11-05 实测踩过：时钟回拨那条用例就是这么红的。
    //
    // 时钟回拨（用户改系统时间）按「刚跑过」处理，不额外触发一次。
    let elapsed = now_ms.saturating_sub(last_run_ms).max(0) as u64;
    elapsed >= STARTUP_THROTTLE.as_millis() as u64
}

/// 两次采样之间是否**跨过了**目标时刻。
///
/// 区间是左开右闭 `(prev, now]`，与旧实现 `target > previousTickAt && target <= now`
/// 一致：正好落在上一轮那一分钟的不重复触发，正好落在这一分钟的触发。
///
/// 跨午夜时 `now < prev`，窗口变成 `(prev, 1440) ∪ [0, now]`。
/// 旧实现 tick 路径在这里是错的（`target <= now` 在 `now` 只有个位数时永远不成立），
/// 所以 00:00 那个默认时刻实际只能靠一次性定时器，定时器一漏就整天不跑。
pub fn crossed_target(prev_mod: i64, now_mod: i64, target_mod: i64) -> bool {
    // 同一分钟既不算「跨过」，也不能掉进下面的跨午夜分支：
    // `prev == now` 时 `prev < now` 不成立，会走 `else`，而 `target <= now`
    // 一旦为真就变成「每分钟都触发」。这条短路不是优化，是正确性。
    if prev_mod == now_mod {
        return false;
    }
    if prev_mod < now_mod {
        prev_mod < target_mod && target_mod <= now_mod
    } else {
        target_mod > prev_mod || target_mod <= now_mod
    }
}

/// 本地日期键，用来保证「同一天只触发一次」。
fn day_key(stamp: &LocalStamp) -> (u16, u16, u16) {
    (stamp.year, stamp.month, stamp.day)
}

/// 读本地墙钟。
#[cfg(windows)]
pub fn local_now() -> Option<LocalStamp> {
    use windows::Win32::System::SystemInformation::GetLocalTime;

    // 安全性：`GetLocalTime` 按值返回结构体，不写调用方内存，无前置条件。
    let t = unsafe { GetLocalTime() };
    if t.wYear == 0 {
        return None;
    }
    Some(LocalStamp {
        year: t.wYear,
        month: t.wMonth,
        day: t.wDay,
        minute_of_day: (t.wHour as i64) * 60 + (t.wMinute as i64),
    })
}

/// 非 Windows 平台：拿不到本地时区，退回 UTC。
///
/// 本仓只跑 Windows；这条分支存在的意义是单测和 `cargo check` 能在别的平台上过。
#[cfg(not(windows))]
pub fn local_now() -> Option<LocalStamp> {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    Some(LocalStamp {
        year,
        month,
        day,
        minute_of_day: rem / 60,
    })
}

#[cfg(not(windows))]
fn civil_from_days(days: i64) -> (u16, u16, u16) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year as u16, m as u16, d as u16)
}

/// 现在（Unix 毫秒）。水位线是毫秒，两边必须同一口径。
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 从设置表里读水位线。读不到按 0 处理 —— 等价于「从来没跑过」。
fn read_watermark(map: &serde_json::Map<String, JsonValue>) -> i64 {
    match map.get(WATERMARK_CONFIG_KEY) {
        Some(JsonValue::Number(n)) => n.as_i64().unwrap_or(0),
        Some(JsonValue::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

/// 读一次「设置 + 水位线」。
///
/// `pub` 是给 `bridge.rs` 的 `memory-organization:settings-changed` 用的：
/// 那条通道的语义就是「让主进程立刻重读一次设置并记日志」，读法必须跟调度器
/// 一致，否则日志会显示一套配置、实际跑的是另一套。
pub fn read_org_settings(data_dir: &Path) -> (OrgSettings, i64) {
    let map = read_settings_map(data_dir);
    let settings = parse_settings(map.get(SETTINGS_STORAGE_KEY));
    (settings, read_watermark(&map))
}

/// 把 `memory-organization:run` 发给渲染层。
///
/// 这条事件在 `events.rs` 的 `MESSAGEPACK_EVENTS` 里，所以 payload 必须是
/// `{__mpBin: base64}` 而不是裸 JSON —— 渲染端 `ipcClient.on` 对它**无条件**
/// 走 `decodeMessagePackPayload`，发 JSON 会直接抛。
fn emit_run(app: &tauri::AppHandle, trigger: &str) {
    use tauri::Emitter;

    let mp = crate::bridge::json_to_mp(&json!({ "trigger": trigger }));
    let mut bytes = Vec::new();
    if let Err(e) = rmpv::encode::write_value(&mut bytes, &mp) {
        log::log_from("memory-organization", &format!("编码 run 事件失败: {e}"));
        return;
    }
    let event = crate::events::to_renderer_event(RUN_CHANNEL);
    let payload = json!({
        "__mpBin": base64::engine::general_purpose::STANDARD.encode(&bytes)
    });
    if let Err(e) = app.emit(&event, payload) {
        log::log_from("memory-organization", &format!("发送 `{event}` 失败: {e}"));
        return;
    }
    log::log_from(
        "memory-organization",
        &format!("已触发记忆整理: trigger={trigger}"),
    );
}

/// 装调度器：起一个后台线程，30 秒一轮。
///
/// 用线程而不是 `tokio::spawn`：这里是阻塞的 `sleep` + 文件读，丢进异步运行时会
/// 占住 worker 线程。线程里每轮只有「读一个小 JSON + 可能 emit 一次」，开销可忽略。
pub fn install(app: tauri::AppHandle, data_dir: PathBuf) {
    let (settings, watermark) = read_org_settings(&data_dir);
    log::log_from(
        "memory-organization",
        &format!(
            "调度器已安装: enabled={} schedule={:?} nightlyMinute={} watermark={} pollMs={}",
            settings.enabled,
            settings.schedule,
            settings.nightly_minute,
            watermark,
            POLL_INTERVAL.as_millis()
        ),
    );

    match std::thread::Builder::new()
        .name("memory-organization".into())
        .spawn(move || run_loop(app, data_dir))
    {
        Ok(_) => {}
        // 起不来不能挡应用 —— 只是记忆整理不会自动跑。
        Err(e) => log::log_from("memory-organization", &format!("调度线程启动失败: {e}")),
    }
}

fn run_loop(app: tauri::AppHandle, data_dir: PathBuf) {
    let started = Instant::now();
    let mut startup_checked = false;
    let mut last_tick = local_now().map(|s| s.minute_of_day);
    let mut fired_day = None;

    loop {
        std::thread::sleep(POLL_INTERVAL);

        // 每轮都重读设置 —— 用户在设置页改完立刻生效，不需要额外通知。
        let (settings, watermark) = read_org_settings(&data_dir);
        let now = local_now();

        // ── 启动模式：延迟 60 秒后做且只做一次 ──
        if !startup_checked && started.elapsed() >= STARTUP_DELAY {
            startup_checked = true;
            if should_fire_startup(&settings, watermark, now_millis()) {
                emit_run(&app, "startup");
                fired_day = now.as_ref().map(day_key);
            } else if settings.schedule == Schedule::Startup {
                log::log_from("memory-organization", "启动整理被节流：20 小时内已跑过");
            }
        }

        // ── 每日模式：跨过目标时刻就触发 ──
        if settings.enabled && settings.schedule == Schedule::Nightly {
            if let Some(stamp) = now {
                if let Some(prev) = last_tick {
                    if crossed_target(prev, stamp.minute_of_day, settings.nightly_minute) {
                        let key = day_key(&stamp);
                        if fired_day != Some(key) {
                            fired_day = Some(key);
                            emit_run(&app, "nightly");
                        }
                    }
                }
                last_tick = Some(stamp.minute_of_day);
            }
        } else if let Some(stamp) = now {
            // 非 nightly 模式也要推进基准，否则切回 nightly 时会拿一个很旧的
            // 采样点做比较，可能把好几个小时前的时刻误判成「刚跨过」。
            last_tick = Some(stamp.minute_of_day);
        }
    }
}

#[cfg(test)]
mod tests;
