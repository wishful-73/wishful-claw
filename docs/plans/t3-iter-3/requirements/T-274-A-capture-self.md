# T-274-A `CaptureAppWindow` 根因已定位：Tauri `is_webview_window()` 语义坑

| 项 | 值 |
|---|---|
| 状态 | **第一层已修 + 实测通过（2026-11-11 19:4x）**；第二层未再出现，判定不存在 |
| 父需求 | T-274 §5.1（dev 盘点时报「根因未定位」） |
| 量具 | `capture-self-evidence.mjs`（已翻转为回归判据）<br>`window-channel-after-pane.mjs`（连带验证） |
| 实测 | 2026-11-11 18:5x 取证；19:4x 修复后复测 |

## 一、结论

**不是「窗口不存在」。只要开过内置浏览器面板，主窗口就不再「算」webview window。**

`get_webview_window("main")` 返回 `None`，是因为 Tauri 的实现多了一层判断：

```rust
// tauri-2.12.5/src/window/mod.rs:1257
pub(crate) fn is_webview_window(&self) -> bool {
    self.webviews().iter().all(|w| w.label() == self.label())
}

// tauri-2.12.5/src/lib.rs:603
fn get_webview_window(&self, label: &str) -> Option<WebviewWindow<R>> {
    self.manager().get_webview(label).and_then(|webview| {
        let window = webview.window();
        if window.is_webview_window() {        // ← 这里 false
            Some(WebviewWindow { window, webview })
        } else {
            None
        }
    })
}
```

`window.webviews()` 的实现是「筛出所有 `window_label == main` 的 webview」：

```rust
// tauri-2.12.5/src/window/mod.rs
pub fn webviews(&self) -> Vec<Webview<R>> {
    self.manager.webview.webviews_lock().values()
        .filter(|w| w.window_label() == self.label())
        .cloned().collect()
}
```

而 `pane/create.rs:146` 用 `add_child` 往主窗口塞子 webview，它们的 `window_label` **也是 `main`**，
label 却是 `pane-wv-1` / `pane-wv-2`。于是：

```
webviews() = [ main(label="main"), pane-wv-1(label="pane-wv-1") ]
all(|w| w.label() == "main") = false      ← pane 一开就永远 false
get_webview_window("main") = None
```

## 二、对照实验（可复跑）

同一个 dev 壳、同一段代码，唯一变量是 pane 在不在：

| 状态 | `window:capture-self` |
|---|---|
| `wv-1` 在 | ❌ `Main window is not available.` |
| `pane:close` 之后 | ✅ 进到了下一步（见 §三） |

跑法：`node scripts/probes/capture-self-evidence.mjs`（探针自己造 pane → 打一次 → 关 pane → 再打一次）。

## 三、连带发现：关掉 pane 之后暴露出第二个问题

关 pane 后错误从「窗口不存在」变成：

```
{"success":false,"error":"Main window is minimized; restore it before capturing."}
```

这条来自 `capture.rs:172` 的 `window.is_minimized().unwrap_or(false)` ——
它是**独立的前置判断**，跑在 `GetClientRect` 之前，不是「拿不到尺寸」的兜底文案。

`tao` 的 `is_minimized()` 就是 `IsIconic(hwnd)`（`tao-0.37.2/.../windows/window.rs:591`）。
对同一时刻用 Win32 量**进程主窗口句柄**：

```
hwnd            = 9046534
IsWindowVisible = True      IsIconic = False     ← 既可见、也没最小化
windowRect      = 15 x 15
clientRect      = 0 x 0
```

于是只剩两种可能，且互相排斥：

| 假设 | 含义 |
|---|---|
| **A** `window.hwnd()` ≠ `MainWindowHandle` | Tauri 持的是另一个 hwnd（15×15 那个占位窗口），对**它** `IsIconic` 为真 |
| **B** `IsIconic` 在跨线程调用时结果不同 | `window_self` 跑在 `spawn_blocking` 线程上，而 `IsIconic` 是线程安全的 Win32 调用，理论上不该有差异 |

实测倾向 **A**：`Get-Process` 给的 `MainWindowHandle` 是 Windows 认定的「主窗口」，
而 Tauri 的 `window.hwnd()` 来自 `WebviewWindow { window, webview }` 里那个 `window` 字段。
**A 与 §一 的根因是同源的**：`get_webview_window` 在 pane 关闭后虽然能返回 `Some`，
但它组装 `WebviewWindow` 时用的是 `webview.window()` —— 拿到的可能是**子 webview 的宿主窗口**。

这条**未完全定死**，留待修完 §一 之后复测（见 §五）。

## 四、影响面（不止 CaptureAppWindow）

同一个 `get_webview_window("main")` 出现在三处，全部受这个语义坑连坐：

| 位置 | 用途 | 症状 |
|---|---|---|
| `desktop/capture.rs:169` | `CaptureAppWindow` | 报「Main window is not available.」 |
| `boot_window.rs:223` | `reveal_main_window`（托盘唤醒） | **只记一行日志就 return**，用户看到的是「点了没反应」 |
| `tray.rs:109` | `toggle_main_window`（托盘单击） | 同上，静默失效 |
| `local_channel.rs:33` | 本地通道取主窗口 | 报「主窗口不存在」 |

**这与用户 T-056/T-057 报的「点任务栏/托盘行为不对」是同一个病灶。**
那几轮一直在调最小化/隐藏的状态机，但根子在「开过浏览器之后主窗口根本查不到」。

对照：`pane/create.rs:63` 用的是 **`get_window("main")`**（不带 webview），
所以面板自己能建出来 —— 作者当时已经绕开了这个坑，但没意识到另外三处也需要绕。

## 五、修法方向（未实施）

### 首选：把三处 `get_webview_window` 换成 `get_window`

`get_window("main")` 走的是 `manager().windows()`，**不经过 `is_webview_window()`**，
所以不受子 webview 污染。`pane/create.rs` 已验证这条路可行。

代价：`get_window` 返回 `Window<R>` 而不是 `WebviewWindow<R>`，拿 hwnd 要改调
`Window::hwnd()`（同样是 `self.window.hwnd()`，无功能差异）。
用不到 webview 专属能力（`eval` / `navigate`）的地方都能换 —— 这三处都只用
`show/hide/unminimize/is_minimized/hwnd`，完全够。

### 备选：修 `hwnd` 拿法

若 §三 那个 `15×15` 是真问题（而不是 `get_window` 也拿错），
则要改用 `GetAncestor(hwnd, GA_ROOT)` 或按窗口类名找真 top-level。

**先做 §五 首选，再复测；不要两处一起改。**

## 六、验收

| 项 | 判据 |
|---|---|
| 复现 | `node scripts/probes/capture-self-evidence.mjs` 判据 1 PASS |
| 修好 | 同一探针 **两条判据同时 PASS**：有 pane 时也成功、关 pane 后也成功 |
| 不回归 | 托盘单点仍能隐藏/显示；`pane:create` 仍能建窗（它本来就对） |

## 七、探针的坑（我自己踩的，写下来免得重犯）

初版探针拿 `desktop:list-windows` 和 `window:get-state` 当对照组，判读逻辑写的是
「两个都坏 ⇒ 是线程问题」。实测这两个通道**壳里根本不存在**，回执是
「channel 在壳侧没有实现」，与我猜的名字不符。

**据此得出的「共同前置条件不满足」是错的结论。**
已删掉那两个假对照组，改成「造 pane / 关 pane」这个唯一变量的真实对照。

教训：**探针里当对照组的调用，必须先确认通道名真实存在**，
否则「对照组失败」会被当成证据用。

## 八、修复记录（2026-11-11 19:2x）

### 已做：四处 `get_webview_window("main")` → `get_window("main")`

| 文件 | 函数 | 换掉之后该正常的行为 |
|---|---|---|
| `desktop/capture.rs:169` | `window_self` | `CaptureAppWindow` 开过浏览器也能拍 |
| `boot_window.rs:223` | `reveal_main_window` | `app:reveal-main-window`（托盘唤醒）不再静默失败 |
| `tray.rs:109` | `toggle_main_window` | 托盘单击不再「点了没反应」 |
| `bridge/local_channel.rs:33` | 本地通道取窗口闭包 | `window:minimize` / `maximize` / `isMaximized` / `close` / `start-drag` 五条 |

四处都只用 `Window` 的方法（`is_minimized` / `is_visible` / `hide` / `show` /
`unminimize` / `set_focus` / `maximize` / `is_maximized` / `close` / `start_dragging` /
`hwnd`），不用 `eval` / `navigate` 这类 webview 专属能力，所以 `Window<R>` 完全够。

### 文档里补了「为什么」而不是只改代码

四处都在调用点上方写清了 Tauri `is_webview_window()` 的 `all()` 判断，
以及「**开过内置浏览器之后**」这个触发条件 —— 否则下一个读代码的人
看到 `get_window` 和 `get_webview_window` 混用，很可能「顺手统一」回带 webview 的版本，
把这个坑重新埋上。

### 待复测（第二层）

§三 那个 `IsIconic=False` 但 `windowRect=15×15` 的疑点**还没定死**。
原计划就是「**先修第一层再复测，不要两处一起改**」——
现在第一层修完了，需要重编 dev 壳跑 `capture-self-evidence.mjs` 两条判据。

如果第二层仍在，才动 `GetAncestor(hwnd, GA_ROOT)` 那条备选。

## 九、复测结果（2026-11-11 19:4x，重编后的 dev 壳 PID 24440）

### 第一层：**修好了**

```
pane            : wv-2
① 有 pane 时     : {"bounds":{...},"data":"iVBORw0KG..."}   ← success: true
② 关 pane 之后   : {"bounds":{...},"data":"iVBORw0KG..."}   ← success: true

判据 1 有 pane 时能拍        : PASS
判据 2 关 pane 后能拍        : PASS
exit=0
```

修之前这条探针的判据 1 是「有 pane 时必须失败」（取证用）。
修好之后如果不翻转判据，就会**修好了反而报 FAIL** —— 已翻转并在脚本头注释写清楚为什么。

### 第二层：**没再出现，判定不存在**

§三 那个 `is_minimized` 报错在修复后**一次都没出现**。
当时的推断是「`window.hwnd()` ≠ `MainWindowHandle`」，但那是在
`get_webview_window` 返回的 `WebviewWindow` 上量的 —— 它组装时用的是
`webview.window()`，可能就是子 webview 的宿主窗口。
换成 `get_window` 之后拿到的是真正的 top-level window，这个疑点自然消失。

**不需要动 `GetAncestor(hwnd, GA_ROOT)`。**

### 连带验证：`window:*` 五条也通了

新探针 `window-channel-after-pane.mjs`（同样先造 pane 再调）：

```
window:isMaximized   : false     PASS
window:maximize      : null      PASS
window:maximize(还原) : null      PASS
exit=0
```

判据是「**没拿到窗口的反面证据**」（抛异常 / 回执带「主窗口不存在」），
不是「返回 true」，因为这些通道本来就返回 `null` / `bool`。

`window:close` 与 `window:start-drag` 刻意不测：前者会关掉 dev 壳把测试搞死，
后者要真实鼠标按下。它们与上面三条**共用同一个 `window()` 闭包**，
闭包能拿到窗口，它们就能拿到。

### 一个日志侧旁证

`~/.wishful-work-dev/logs/2026-11-11.log` 里：

```
09:14:07  桌面操作 window:capture-self ⇒ success=false error=Main window is not available.
09:16:25  桌面操作 window:capture-self ⇒ success=false error=Main window is not available.
```

那是修复前的。修复后全程 `主窗口不存在` 出现 **0 次**。

（注：从渲染层 `window.api.invoke` 调 `window:capture-self` 走 `local_channel`，
不打上面这条 worker 日志 —— 所以日志里不会出现新的 success 行，
行为证据以探针回执为准。）

### 探针自己的一个坑（记下来）

`window-channel-after-pane.mjs` 初版判据写的是 `typeof v === 'object'`，
结果**全 FAIL** —— 但回执 `false` / `null` 明明是成功值。
判据把正常结果判成了失败，与 T-274-B 那个「假判据」是同一类错误：
**判据本身必须先被验证一次**，不能写完就信。
