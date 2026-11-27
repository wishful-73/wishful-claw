//! 快捷启动的配置与落盘（`launcher:get-config` / `update-config`，T-175）。
//!
//! 对应旧实现 `src/main/quick-launcher/config.ts`。**文件名必须叫
//! `launcher-config.json`**：旧实现同名字段是 `CONFIG_FILE = join(DATA_DIR,
//! 'launcher-config.json')`，本仓数据目录与旧实现分开（`.wishful-claw[-dev]` vs
//! `.wishful-claw[-dev]`），所以即使文件名相同也不会互相污染 —— 但如果换了名字，
//! 将来从旧实现同步用户配置时会静默读不到，那种问题最难查。
//!
//! ## 默认键位（T-409 之后三处统一）
//!
//! 快速搜索 `Alt+Space`、剪贴板 `Alt+V`、主窗口显示/隐藏 `Alt+B` —— 三处都开箱可按，
//! 与旧实现 `ShortcutsPanel.tsx:255` 的「default Alt+Space」文案一致。
//!
//! T-197 曾经把这边迁到 `Alt+Shift+Space`（dev）/ `Ctrl+Alt+Space`（打包版），理由是
//! `RegisterHotKey` 进程级独占、同机还装着旧实现。T-409 按用户要求掉头：本仓已是日常主用，
//! **按不出来比撞键更难受**，所以默认值统一回 `Alt+Space`，只保留一条「历史默认值 ⇒
//! Alt+Space」的迁移（见 `migrate_default_accelerator`）。
//!
//! 旧实现 `loadConfig` 的注释也印证这点：`accelerators.length > 0 ? accelerators :
//! DEFAULT_CONFIG.accelerators` —— 存盘里写成空数组时会**回落**到默认值。这里照抄，
//! 不「优化」成「空就是空」：否则用户在旧版本里把键位清空、升级后又变成可用的默认
//! 键位，行为会跳。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};

/// 配置文件名。与旧实现同名，理由见模块头。
pub const CONFIG_FILE_NAME: &str = "launcher-config.json";

/// 自定义应用（`customApps` / `launchHistory` 的元素）。
///
/// 与旧实现 `types.ts:29` 的 `CustomApp` 逐字段一致 —— 这两个数组都会被渲染层
/// 直接读，少一个字段界面就少一块。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomApp {
    pub name: String,
    pub path: String,
}

/// 启动器整份配置。字段名与旧实现 `LauncherConfig` 一致（camelCase 给渲染层）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 总开关。关掉时快捷键全部注销，窗口也不响应。
    pub enabled: bool,
    /// 唤起窗口的全局快捷键。**多对一**：任一个都能打开（`window.ts:41`）。
    pub accelerators: Vec<String>,
    /// 用户手动添加的应用。
    pub custom_apps: Vec<CustomApp>,
    /// 启动历史，`unshift` 在头、上限 30 条。
    pub launch_history: Vec<CustomApp>,
    /// Everything 本体（GUI）路径，T-176 用。空串 = 未指定。
    ///
    /// 本刀不实现文件搜索，但**字段必须已经在**：渲染层 `main.tsx:374-379`
    /// 一挂载就读 `launcher:get-config` 之外的两条 status，而配置里的这两个槽位
    /// 是由 `launcher:update-config` 整体回写的。少字段会被 patch 逻辑当成
    /// 「保持默认」，一旦 T-176 补上就出现「用户手选的路径凭空丢了」。
    pub everything_exe_path: String,
    /// `everything_exe_path` 是自动探测绑定的（true）还是用户手选的（false）。
    pub everything_exe_path_auto: bool,
    /// 取数用的 `es.exe` 路径，T-176 用。
    pub es_exe_path: String,
    /// `es_exe_path` 是自动探测绑定的还是用户手选的。
    pub es_exe_path_auto: bool,
    /// 文件搜索窗上次的宽度（逻辑像素，T-182）。`0` = 没记过，用默认 960。
    ///
    /// 存配置里而不是单独一个文件：这两个数跟启动器是同一类「用户自己的窗口偏好」，
    /// 多开一个文件就多一处要处理 BOM / 损坏回退。
    #[serde(default)]
    pub file_search_width: f64,
    /// 文件搜索窗上次的高度（逻辑像素，T-182）。`0` = 没记过，用默认 640。
    #[serde(default)]
    pub file_search_height: f64,
}

/// 启动历史的条数上限。旧实现 `ipc.ts:94` 同值。
pub const HISTORY_LIMIT: usize = 30;

/// 快速搜索的默认唤起键位（T-409）。
///
/// 与旧实现 `config.ts:21` 同值，也与设置页文案「默认 Alt+Space」一致。
pub const DEFAULT_ACCELERATOR: &str = "Alt+Space";

/// 本仓 dev 实例的历史默认值（T-197 的错开方案，T-409 已废弃）。
///
/// **只作迁移判据**：配置里恰好是这个值时，说明用户从没改过键，可以安全地拉回
/// [`DEFAULT_ACCELERATOR`]。
pub const LEGACY_DEV_ACCELERATOR: &str = "Alt+Shift+Space";

/// 本仓打包版的历史默认值（T-197 的错开方案，T-409 已废弃）。只作迁移判据。
pub const LEGACY_PROD_ACCELERATOR: &str = "Ctrl+Alt+Space";

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            // 旧实现 `config.ts:21` 同值。理由见模块头。
            accelerators: vec![DEFAULT_ACCELERATOR.to_string()],
            custom_apps: Vec::new(),
            launch_history: Vec::new(),
            everything_exe_path: String::new(),
            everything_exe_path_auto: false,
            es_exe_path: String::new(),
            es_exe_path_auto: false,
            file_search_width: 0.0,
            file_search_height: 0.0,
        }
    }
}

/// 读配置。文件缺失或损坏回默认值，**不整体作废**。
///
/// 逐字段合并而不是 `from_str::<Config>`：旧实现 `loadConfig` 就是逐字段判类型，
/// 用户手改配置少写一个字段时整体反序列化会把他改过的其它字段一起丢掉。
pub fn load_config(dir: &Path) -> Config {
    let Ok(text) = std::fs::read_to_string(dir.join(CONFIG_FILE_NAME)) else {
        return Config::default();
    };
    crop_bom_then_parse(&text)
}

/// 剥 BOM 再解析。
///
/// 单独拆出来是因为 **T-083 的教训**（见 `bridge.rs::strip_bom`）：`serde_json`
/// 不认 `EF BB BF`，而 Windows 上一堆工具会顺手加 BOM。这里如果不剥，用户用
/// 记事本改过配置之后整份配置会静默回退到默认值 —— 表现是「我明明改过快捷键，
/// 重启就变回去了」。
fn crop_bom_then_parse(text: &str) -> Config {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Ok(parsed) = serde_json::from_str::<JsonValue>(text) else {
        return Config::default();
    };
    apply_patch(&Config::default(), &parsed)
}

/// 写配置。失败只留痕，内存里的值仍然管本次会话。
pub fn save_config(dir: &Path, config: &Config) {
    let _ = std::fs::create_dir_all(dir);
    let Ok(text) = serde_json::to_string_pretty(config) else {
        return;
    };
    if let Err(error) = std::fs::write(dir.join(CONFIG_FILE_NAME), text) {
        crate::log::log_from("launcher", &format!("配置写盘失败：{error}"));
    }
}

/// 历史默认键位迁移（T-197 → T-409 掉头）。返回是否真的改了。
///
/// 判断条件故意收得很紧：`accelerators` **恰好是一条**、且**正好等于**本仓 T-197 写下的
/// 那两个错开值之一（dev `Alt+Shift+Space` / 打包版 `Ctrl+Alt+Space`）—— 也就是
/// 「用户从没改过键，只是被旧默认值带着走」。命中就拉回 [`DEFAULT_ACCELERATOR`]。
///
/// 用户自己配成 `Ctrl+Alt+L` 的，一个字符都不能碰；反过来，只判「长度 1」或
/// 「包含 Alt」都会误伤（用户可能只留了一个自定义键）。
///
/// 纯函数、不写盘、不打日志 —— 落盘和留痕由 [`Store::load`] 做，
/// 这样单测能直接喂 `Config` 验，不用换目录也不用抓日志。
fn migrate_default_accelerator(config: &mut Config) -> bool {
    if config.accelerators.len() != 1 {
        return false;
    }
    let current = config.accelerators[0].as_str();
    if current != LEGACY_DEV_ACCELERATOR && current != LEGACY_PROD_ACCELERATOR {
        return false;
    }
    config.accelerators = vec![DEFAULT_ACCELERATOR.to_string()];
    true
}

/// 解析 `customApps` / `launchHistory` 这类 `CustomApp[]`。
///
/// 元素必须**同时**有字符串 `name` 和 `path`，缺一个就整条丢掉。为什么整条丢而不是补空串：
/// 这两个数组会被渲染层直接拿去显示和点击启动 —— 只有 `name` 的记录点下去是空动作，
/// 只有 `path` 的显示成一行空白。都是「看着有、用不了」，比不显示更难受。
///
/// 返回 `None` 表示「字段不存在或不是数组」，调用方据此决定要不要覆盖；
/// 元素级过滤不改变「这是一次有效赋值」的判断，避免手改坏一条就把整个历史清空。
fn parse_custom_apps(value: &JsonValue) -> Option<Vec<CustomApp>> {
    let items = value.as_array()?;
    Some(
        items
            .iter()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?;
                let path = item.get("path")?.as_str()?;
                Some(CustomApp {
                    name: name.to_string(),
                    path: path.to_string(),
                })
            })
            .collect(),
    )
}

/// 从渲染层传来的 `Partial<Config>` 合并。**只碰出现的字段**。///
/// 旧实现 `ipc.ts:150` 是 `setConfig({ ...getConfig(), ...patch })` —— 展开合并，
/// 传了什么改什么。这里等价，只是逐字段判类型：来自渲染层的值一律当不可信数据看
/// （旧实现那份 `any` 展开会把一个字符串塞进 `accelerators`，然后在注册时炸掉）。
///
/// **读盘也走这里**（见 [`crop_bom_then_parse`]），所以这个函数必须覆盖 `Config` 的
/// 每一个字段。漏一个的后果不是「读不到」，而是「读成默认值后再写盘，把用户数据抹掉」——
/// T-197 让 `Store::load` 开始写盘时就撞上了：`customApps` / `launchHistory` /
/// `fileSearch*` 当时都不在这里，一启动就把用户的启动历史清空。
/// `every_field_round_trips_through_load` 这条单测就是钉这个的。
pub fn apply_patch(current: &Config, patch: &JsonValue) -> Config {
    let mut next = current.clone();
    if let Some(value) = patch.get("enabled").and_then(|v| v.as_bool()) {
        next.enabled = value;
    }
    if let Some(items) = patch.get("accelerators").and_then(|v| v.as_array()) {
        // 去重照旧实现 `indexOf(value) === index`：同一个键位注册两次，第二次必然
        // 失败并报「被占用」，用户会以为自己键位冲突。
        let mut seen: Vec<String> = Vec::new();
        for item in items.iter().filter_map(|item| item.as_str()) {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !seen.iter().any(|existing| existing == trimmed) {
                seen.push(trimmed.to_string());
            }
        }
        // **空数组回落默认值** —— 与 `main_window_config` 相反，理由见模块头。
        next.accelerators = if seen.is_empty() {
            Config::default().accelerators
        } else {
            seen
        };
    }
    if let Some(items) = patch.get("customApps").and_then(parse_custom_apps) {
        next.custom_apps = items;
    }
    if let Some(items) = patch.get("launchHistory").and_then(parse_custom_apps) {
        next.launch_history = items;
    }
    // 下面四个是 T-176 / T-182 的槽位。本刀不改动它们的行为，但必须能原样存取 ——
    // 渲染层的设置视图会把整份 config 交回来，漏一个就会把用户的路径清空。
    if let Some(value) = patch.get("everythingExePath").and_then(|v| v.as_str()) {
        next.everything_exe_path = value.to_string();
    }
    if let Some(value) = patch.get("everythingExePathAuto").and_then(|v| v.as_bool()) {
        next.everything_exe_path_auto = value;
    }
    if let Some(value) = patch.get("esExePath").and_then(|v| v.as_str()) {
        next.es_exe_path = value.to_string();
    }
    if let Some(value) = patch.get("esExePathAuto").and_then(|v| v.as_bool()) {
        next.es_exe_path_auto = value;
    }
    // `0` 是「没记过」的哨兵值，不是合法尺寸 —— 但这里不做 `> 0` 过滤：
    // 真写坏了就原样留着，让开窗逻辑（`unwrap_or` 默认）去兜，胜过在解析层偷偷改写。
    if let Some(value) = patch.get("fileSearchWidth").and_then(|v| v.as_f64()) {
        next.file_search_width = value;
    }
    if let Some(value) = patch.get("fileSearchHeight").and_then(|v| v.as_f64()) {
        next.file_search_height = value;
    }
    next
}

/// 记一条启动历史：去重、置顶、截断到 [`HISTORY_LIMIT`]。
///
/// 拆成纯函数是为了能单测 —— 这段逻辑（先按 path 去重再 unshift 再 slice）
/// 在旧实现 `ipc.ts:92-94` 里是内联的三行，测不到。
pub fn record_launch(history: &mut Vec<CustomApp>, entry: CustomApp) {
    history.retain(|existing| existing.path != entry.path);
    history.insert(0, entry);
    history.truncate(HISTORY_LIMIT);
}

/// 配置的 JSON 形状（`launcher:get-config` 的返回值，也是 update 的返回基底）。
pub fn config_to_json(config: &Config) -> JsonValue {
    json!({
        "enabled": config.enabled,
        "accelerators": config.accelerators,
        "customApps": config.custom_apps,
        "launchHistory": config.launch_history,
        "everythingExePath": config.everything_exe_path,
        "everythingExePathAuto": config.everything_exe_path_auto,
        "esExePath": config.es_exe_path,
        "esExePathAuto": config.es_exe_path_auto,
    })
}

/// 运行期状态：内存里的配置 + 落盘目录。
///
/// 与 `main_window_config::Store` 同构。改一次写一次盘就够了：用户改配置是分钟级，
/// 不是剪贴板那种 250 ms 轮询级。
pub struct Store {
    inner: std::sync::Mutex<Config>,
    dir: PathBuf,
    /// 文件搜索窗的**待消费初始关键词**（T-176）。
    ///
    /// 为什么放在这里而不是 `AppState`：它的生命周期跟着「启动器 → 文件搜索窗」
    /// 这一次交接走，与配置是同一类进程内状态；单独开一个字段就要在 `main.rs`、
    /// `bridge.rs`、测试桩三处各加一份。
    ///
    /// **取完即清空**（[`Store::take_initial_keyword`]）：首次开窗时渲染层的
    /// `useEffect` 还没挂上监听，推送必丢（`main.tsx:326-333`）—— 所以只能存槽让它来取。
    pending_file_search_keyword: std::sync::Mutex<String>,
    /// 文件搜索窗的**待落盘**尺寸（T-182）。
    ///
    /// 拖动窗口时 `Resized` 事件很密，每次都写盘纯属浪费；但也**不能只在关窗时读** ——
    /// 那时窗口已经在销毁流程里，`inner_size()` 拿到的不一定还是用户调好的值。
    /// 所以拖动时把数存这儿（内存），关窗前 [`Store::flush_file_search_size`] 写一次盘。
    ///
    /// `None` = 本次会话没拖过，不必写。
    pending_file_search_size: std::sync::Mutex<Option<(f64, f64)>>,
}
impl Store {
    /// 读盘建 Store。
    ///
    /// 读盘时顺带跑一次历史默认键位迁移（T-409）。迁移命中时立刻落盘：本仓的数据目录
    /// 与旧实现物理隔离，写了不会互相污染；不落盘的话每次启动都重算一遍，
    /// 而 `launcher:get-config` 返回的又是迁移后的值 ——
    /// 「配置显示 A、文件里是 B」这种不一致最难查。
    pub fn load(dir: &Path) -> Self {
        let mut config = load_config(dir);
        if migrate_default_accelerator(&mut config) {
            crate::log::log_from(
                "launcher",
                &format!(
                    "默认键位迁移：T-197 的错开值 → {}（T-409 三处统一）",
                    config.accelerators.first().map(String::as_str).unwrap_or("?")
                ),
            );
            save_config(dir, &config);
        }
        Self {
            inner: std::sync::Mutex::new(config),
            dir: dir.to_path_buf(),
            pending_file_search_keyword: std::sync::Mutex::new(String::new()),
            pending_file_search_size: std::sync::Mutex::new(None),
        }
    }

    /// 存一个待消费的初始关键词（启动器点「搜索文件」时用，T-176）。
    pub fn set_initial_keyword(&self, keyword: &str) {
        let mut guard = self
            .pending_file_search_keyword
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = keyword.trim().to_string();
    }

    /// 取走待消费的初始关键词，**取完即清空**（旧实现 `file-search.ts:274` 同语义）。
    ///
    /// 不清空的话，用户下次刷新页面又会拿到上次的词，看着像「自己跳出来了」。
    pub fn take_initial_keyword(&self) -> String {
        let mut guard = self
            .pending_file_search_keyword
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    }

    /// 记住文件搜索窗的尺寸（内存，不落盘）。见 `pending_file_search_size` 字段注释。
    pub fn remember_file_search_size(&self, width: f64, height: f64) {
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return;
        }
        let mut guard = self
            .pending_file_search_size
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some((width, height));
    }

    /// 把记住的尺寸写进配置并落盘。没拖过就什么都不做。
    pub fn flush_file_search_size(&self) {
        let size = *self
            .pending_file_search_size
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some((width, height)) = size else {
            return;
        };
        self.mutate(|config| {
            config.file_search_width = width;
            config.file_search_height = height;
        });
    }

    /// 锁中毒时照常取用：里面是纯配置数据，没有「被破坏后继续用会出错」的不变量。
    fn lock(&self) -> std::sync::MutexGuard<'_, Config> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn config(&self) -> Config {
        self.lock().clone()
    }

    /// 合并 patch、落盘、返回合并后的整份配置。
    pub fn update(&self, patch: &JsonValue) -> Config {
        let next = {
            let mut guard = self.lock();
            *guard = apply_patch(&guard, patch);
            guard.clone()
        };
        save_config(&self.dir, &next);
        next
    }

    /// 就地改一份配置再落盘（自定义应用增删、记启动历史用）。
    ///
    /// 单独给一个 `mutate` 而不是让调用方拿 `config()` 改完再 `update()`：
    /// 后者要构造 patch JSON，读写一个 `Vec<CustomApp>` 得来回序列化，纯浪费。
    pub fn mutate<F: FnOnce(&mut Config)>(&self, change: F) -> Config {
        let next = {
            let mut guard = self.lock();
            change(&mut guard);
            guard.clone()
        };
        save_config(&self.dir, &next);
        next
    }
}

#[cfg(test)]
mod tests;
