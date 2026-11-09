//! 快捷启动的配置与落盘（`launcher:get-config` / `update-config`，T-175）。
//!
//! 对应主仓 `src/main/quick-launcher/config.ts`。**文件名必须叫
//! `launcher-config.json`**：主仓同名字段是 `CONFIG_FILE = join(DATA_DIR,
//! 'launcher-config.json')`，本仓数据目录与主仓分开（`.wishful-work[-dev]` vs
//! `.wishful-claw[-dev]`），所以即使文件名相同也不会互相污染 —— 但如果换了名字，
//! 将来从主仓同步用户配置时会静默读不到，那种问题最难查。
//!
//! ## 与 `main_window_config` 的一处**有意的不同**
//!
//! 这边的 `accelerators` **有默认值 `["Alt+Space"]`**，那边是空数组。
//!
//! 理由在主仓的 UI 文案里写着（`ShortcutsPanel.tsx:255`「default Alt+Space」）：
//! 启动器是「装上就该能按出来」的功能，没默认键位等于没功能；而主窗口的显示/
//! 隐藏是**额外的**便利，抢了一个全系统唯一的键位去绑一个本来点托盘就能做的事，
//! 才是真的冒犯。
//!
//! 主仓 `loadConfig` 的注释也印证这点：`accelerators.length > 0 ? accelerators :
//! DEFAULT_CONFIG.accelerators` —— 存盘里写成空数组时会**回落**到默认值。这里照抄，
//! 不「优化」成「空就是空」：否则用户在旧版本里把键位清空、升级后又变成可用的默认
//! 键位，行为会跳。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};

/// 配置文件名。与主仓同名，理由见模块头。
pub const CONFIG_FILE_NAME: &str = "launcher-config.json";

/// 自定义应用（`customApps` / `launchHistory` 的元素）。
///
/// 与主仓 `types.ts:29` 的 `CustomApp` 逐字段一致 —— 这两个数组都会被渲染层
/// 直接读，少一个字段界面就少一块。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomApp {
    pub name: String,
    pub path: String,
}

/// 启动器整份配置。字段名与主仓 `LauncherConfig` 一致（camelCase 给渲染层）。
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

/// 启动历史的条数上限。主仓 `ipc.ts:94` 同值。
pub const HISTORY_LIMIT: usize = 30;

/// **主仓**的默认唤起键位（`config.ts:21`）。
///
/// 本仓**不直接用这个值** —— 它只是迁移判据：配置里恰好是这个值时，说明用户从没改过键，
/// 可以安全地换成本仓自己的键位。理由见 [`DEV_DEFAULT_ACCELERATOR`]。
pub const UPSTREAM_DEFAULT_ACCELERATOR: &str = "Alt+Space";

/// 本仓 dev 实例的默认唤起键位（T-197）。
///
/// `RegisterHotKey` 是**进程级独占**：正式版 Wishful Claw 先启动占住 `Alt+Space`，
/// 本仓后启动就永远 `HotKey already registered` —— 用户按 `Alt+Space`
/// 弹出来的是正式版，看着像「快捷启动没迁过来」。
///
/// 所以本仓的键位必须与主仓错开。dev 多要一个 `Shift`，打包版换到 `Ctrl+Alt`
/// （见 [`PROD_DEFAULT_ACCELERATOR`]）—— 三个实例同时开也各按各的。
pub const DEV_DEFAULT_ACCELERATOR: &str = "Alt+Shift+Space";

/// 本仓打包版的默认唤起键位（T-197）。
///
/// 为什么不跟主仓一样用 `Alt+Space`：本仓是**独立产品**（Wishful Work），
/// 与主仓（Wishful Claw）同时装在一台机器上是常态 —— 尤其是这个仓的开发场景，
/// 正式版天天在用、本仓的包也要验。两个都绑 `Alt+Space` 必然有一个按不出来。
///
/// `Ctrl+Alt+Space` 与 dev 的 `Alt+Shift+Space` 也不冲突，所以
/// 「正式版 + 本仓打包版 + 本仓 dev」三个全开时互不干扰。
pub const PROD_DEFAULT_ACCELERATOR: &str = "Ctrl+Alt+Space";

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            // 主仓 `config.ts:21` 同值。理由见模块头。
            accelerators: vec!["Alt+Space".to_string()],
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
/// 逐字段合并而不是 `from_str::<Config>`：主仓 `loadConfig` 就是逐字段判类型，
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

/// 默认键位迁移（T-197）。返回是否真的改了。
///
/// 判断条件故意收得很紧，**两条全中才动**：
///
/// 1. `accelerators` **恰好是** `["Alt+Space"]` —— 也就是用户从没改过键（主仓默认值）；
/// 2. 换成本仓自己的默认值（dev / prod 各一个，见模块常量）。
///
/// 第一条是这条迁移能被接受的前提。用户自己配成 `Ctrl+Alt+L` 的，一个字符都不能碰；
/// 反过来，只判「长度 1」或「包含 Alt+Space」都会误伤（用户可能只留了一个自定义键）。
///
/// 纯函数、不写盘、不打日志 —— 落盘和留痕由 [`Store::load`] 做，
/// 这样单测能直接喂 `Config` 验，不用换目录也不用抓日志。
fn migrate_default_accelerator(config: &mut Config, is_dev: bool) -> bool {
    if config.accelerators.len() != 1 || config.accelerators[0] != UPSTREAM_DEFAULT_ACCELERATOR {
        return false;
    }
    config.accelerators = vec![if is_dev {
        DEV_DEFAULT_ACCELERATOR.to_string()
    } else {
        PROD_DEFAULT_ACCELERATOR.to_string()
    }];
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
/// 主仓 `ipc.ts:150` 是 `setConfig({ ...getConfig(), ...patch })` —— 展开合并，
/// 传了什么改什么。这里等价，只是逐字段判类型：来自渲染层的值一律当不可信数据看
/// （主仓那份 `any` 展开会把一个字符串塞进 `accelerators`，然后在注册时炸掉）。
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
        // 去重照主仓 `indexOf(value) === index`：同一个键位注册两次，第二次必然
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
/// 在主仓 `ipc.ts:92-94` 里是内联的三行，测不到。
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
    /// `is_dev` 只用来决定**一次**默认键位迁移的目标值（[`DEV_DEFAULT_ACCELERATOR`] /
    /// [`PROD_DEFAULT_ACCELERATOR`]，T-197）。迁移命中时立刻落盘：本仓的数据目录
    /// 与主仓物理隔离，写了不会互相污染；不落盘的话每次启动都重算一遍，
    /// 而 `launcher:get-config` 返回的又是迁移后的值 ——
    /// 「配置显示 A、文件里是 B」这种不一致最难查。
    pub fn load(dir: &Path, is_dev: bool) -> Self {
        let mut config = load_config(dir);
        if migrate_default_accelerator(&mut config, is_dev) {
            crate::log::log_from(
                "launcher",
                &format!(
                    "默认键位 {UPSTREAM_DEFAULT_ACCELERATOR} → {}（本仓与主仓错开，T-197）",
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

    /// 取走待消费的初始关键词，**取完即清空**（主仓 `file-search.ts:274` 同语义）。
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
mod tests {
    use super::*;

    /// 每条测试一个独立目录（文件名带进程号 + 序号，避免并行撞车）。
    fn temp_dir() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "wishful-launcher-config-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// `Partial` 语义：没传的字段原样保留。
    #[test]
    fn patch_only_touches_present_fields() {
        let current = Config {
            enabled: false,
            accelerators: vec!["Ctrl+Alt+L".into()],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "enabled": true }));
        assert!(next.enabled);
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L"]);
    }

    /// **空数组回落默认值** —— 与主窗口配置相反，这是主仓 `loadConfig:55` 的口径。
    #[test]
    fn empty_accelerators_fall_back_to_default() {
        let next = apply_patch(&Config::default(), &json!({ "accelerators": [] }));
        assert_eq!(next.accelerators, vec!["Alt+Space"]);
    }

    /// 去重 + 去空白。
    #[test]
    fn accelerators_are_deduped_and_trimmed() {
        let next = apply_patch(
            &Config::default(),
            &json!({ "accelerators": [" Ctrl+Alt+L ", "Ctrl+Alt+L", "  ", "Alt+Q"] }),
        );
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L", "Alt+Q"]);
    }

    /// 类型不对的值直接忽略，不能当成空数组去回落默认 —— 否则一次脏数据
    /// 就把用户的键位重置了。
    #[test]
    fn wrong_typed_patch_is_ignored() {
        let current = Config {
            accelerators: vec!["Ctrl+Alt+L".into()],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "accelerators": "Ctrl+Alt+L" }));
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+L"]);
    }

    /// T-176 的四个槽位必须能原样存取 —— 漏掉任何一个都会把用户手选的路径清空。
    #[test]
    fn everything_slots_roundtrip() {
        let next = apply_patch(
            &Config::default(),
            &json!({
                "everythingExePath": "C:\\Tools\\Everything.exe",
                "everythingExePathAuto": true,
                "esExePath": "C:\\Tools\\es.exe",
                "esExePathAuto": false,
            }),
        );
        assert_eq!(next.everything_exe_path, "C:\\Tools\\Everything.exe");
        assert!(next.everything_exe_path_auto);
        assert_eq!(next.es_exe_path, "C:\\Tools\\es.exe");
        assert!(!next.es_exe_path_auto);

        let value = config_to_json(&next);
        assert_eq!(value["everythingExePath"], "C:\\Tools\\Everything.exe");
        assert_eq!(value["esExePath"], "C:\\Tools\\es.exe");
    }

    /// 启动历史：同 path 去重 + 置顶 + 截断。
    #[test]
    fn history_dedupes_and_leads() {
        let mut history = vec![
            CustomApp { name: "A".into(), path: "a.exe".into() },
            CustomApp { name: "B".into(), path: "b.exe".into() },
        ];
        record_launch(&mut history, CustomApp { name: "B".into(), path: "b.exe".into() });
        assert_eq!(history[0].path, "b.exe");
        assert_eq!(history.len(), 2);
    }

    /// 上限 30 条，超出砍尾不是砍头 —— 刚用过的那条必须在。
    #[test]
    fn history_is_truncated() {
        let mut history: Vec<CustomApp> = (0..HISTORY_LIMIT)
            .map(|i| CustomApp { name: format!("app{i}"), path: format!("app{i}.exe") })
            .collect();
        record_launch(&mut history, CustomApp { name: "new".into(), path: "new.exe".into() });
        assert_eq!(history.len(), HISTORY_LIMIT);
        assert_eq!(history[0].path, "new.exe");
        assert_eq!(history.last().unwrap().path, format!("app{}.exe", HISTORY_LIMIT - 2));
    }

    /// BOM 必须剥掉 —— 否则 PowerShell/记事本改过的配置整份静默失效（T-083）。
    #[test]
    fn bom_is_stripped() {
        let config = crop_bom_then_parse("\u{feff}{\"enabled\": false}");
        assert!(!config.enabled);
    }

    /// 默认值：开、Alt+Space、无自定义应用与历史。
    #[test]
    fn defaults_are_ready_to_use() {
        let config = Config::default();
        assert!(config.enabled);
        assert_eq!(config.accelerators, vec!["Alt+Space"]);
        assert!(config.custom_apps.is_empty());
        assert!(config.launch_history.is_empty());
    }

    /// T-197：dev 实例的默认键位必须让开主仓的 `Alt+Space`。
    #[test]
    fn dev_migrates_default_accelerator() {
        let mut config = Config::default();
        assert!(migrate_default_accelerator(&mut config, true));
        assert_eq!(config.accelerators, vec![DEV_DEFAULT_ACCELERATOR]);
    }

    /// T-197：打包版也要让开 —— 正式版与打包版同时装是常态。
    #[test]
    fn prod_migrates_default_accelerator() {
        let mut config = Config::default();
        assert!(migrate_default_accelerator(&mut config, false));
        assert_eq!(config.accelerators, vec![PROD_DEFAULT_ACCELERATOR]);
    }

    /// T-197：三个实例的键位互不相同，否则「正式版 + 打包版 + dev」全开时必有一个失效。
    #[test]
    fn default_accelerators_are_all_distinct() {
        assert_ne!(UPSTREAM_DEFAULT_ACCELERATOR, DEV_DEFAULT_ACCELERATOR);
        assert_ne!(UPSTREAM_DEFAULT_ACCELERATOR, PROD_DEFAULT_ACCELERATOR);
        assert_ne!(DEV_DEFAULT_ACCELERATOR, PROD_DEFAULT_ACCELERATOR);
    }

    /// T-197：用户自己改过的键位不迁移 —— 这条比上面几条都重要，
    /// 迁移逻辑误伤用户配置的代价远大于「多一次注册失败」。
    #[test]
    fn customized_accelerator_is_never_migrated() {
        for custom in [vec!["Ctrl+Alt+L".to_string()], vec!["Alt+Space".to_string(), "Ctrl+K".to_string()]] {
            for is_dev in [true, false] {
                let mut config = Config::default();
                config.accelerators = custom.clone();
                assert!(!migrate_default_accelerator(&mut config, is_dev));
                assert_eq!(config.accelerators, custom);
            }
        }
    }

    /// T-197 撞出来的既存 bug 的回归：`load_config` 走 `apply_patch`，
    /// 而 `apply_patch` 一度只认 6 个字段 —— 读盘时 `customApps` / `launchHistory` /
    /// `fileSearch*` 全变默认值。`Store::load` 一旦写盘（本需求的键位迁移），
    /// 用户的启动历史就被抹掉了（真机上 4 条历史归零）。
    ///
    /// 这条钉的是规约：**`Config` 的每一个字段都必须能经 `load` 原样回来**。
    /// 以后加字段忘了同步 `apply_patch`，这里会红 —— 不靠人记。
    #[test]
    fn every_field_round_trips_through_load() {
        let dir = temp_dir();
        let original = Config {
            enabled: false,
            accelerators: vec!["Ctrl+Alt+L".to_string()],
            custom_apps: vec![CustomApp {
                name: "记事本".to_string(),
                path: r"C:\Windows\notepad.lnk".to_string(),
            }],
            launch_history: vec![
                CustomApp {
                    name: "Chrome".to_string(),
                    path: r"C:\b.lnk".to_string(),
                },
                CustomApp {
                    name: "微信".to_string(),
                    path: r"C:\c.lnk".to_string(),
                },
            ],
            everything_exe_path: r"D:\everything.exe".to_string(),
            everything_exe_path_auto: true,
            es_exe_path: r"D:\es.exe".to_string(),
            es_exe_path_auto: true,
            file_search_width: 1234.0,
            file_search_height: 567.0,
        };
        save_config(&dir, &original);
        let loaded = load_config(&dir);
        assert_eq!(loaded, original, "整份配置必须经 load 原样回来");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 元素级容错：坏了一条不该牵连整个数组。
    ///
    /// 用户手改配置漏了 `path`，那条丢掉，其余照常 —— 不能因为一条残记录
    /// 把 30 条启动历史全清空（那正是上面那条 bug 的放大版）。
    #[test]
    fn malformed_history_entry_is_dropped_individually() {
        let config = crop_bom_then_parse(
            r#"{
                "launchHistory": [
                    { "name": "好的一条", "path": "C:\\a.lnk" },
                    { "name": "缺 path" },
                    { "path": "C:\\b.lnk" },
                    { "name": "另一条好的", "path": "C:\\c.lnk" }
                ]
            }"#,
        );
        assert_eq!(config.launch_history.len(), 2);
        assert_eq!(config.launch_history[0].name, "好的一条");
        assert_eq!(config.launch_history[1].name, "另一条好的");
    }

    /// `launchHistory` 不是数组时不动原值 —— 保住 `current` 里的历史。
    #[test]
    fn non_array_history_keeps_current_value() {
        let current = Config {
            launch_history: vec![CustomApp {
                name: "保留".to_string(),
                path: r"C:\keep.lnk".to_string(),
            }],
            ..Config::default()
        };
        let next = apply_patch(&current, &json!({ "launchHistory": "坏了" }));
        assert_eq!(next.launch_history, current.launch_history);
    }
}
