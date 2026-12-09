# 02 WebView2 宿主

| 项 | 内容 |
|---|---|
| 归属层 | 壳 Rust |
| 状态 | `已实现(Win)` |
| Windows 实现 | `pane/cdp.rs:CallDevToolsProtocolMethod`、`boot_window.rs`（`initialization_script`）、`minimize_freeze.rs`（`SetIsVisible(false)`）、`webview_watch.rs`、`shim.rs` |
| 依赖的 Windows 原语 | `ICoreWebView2Controller::SetIsVisible`、`ICoreWebView2::CallDevToolsProtocolMethod`、user data directory、WebView2 五进程模型 |
| 其它平台等价物 | macOS WKWebView：`WKUserScript(atDocumentStart)` 做注入、Web Inspector 协议（需 `ios-webkit-debug-proxy` 一类工具）部分替代 CDP；Linux WebKitGTK：`WebKitUserContentManager::add_script`、`WebKitWebInspector` / RemoteInspector |
| 判据 | 注入脚本在**首帧之前**生效（UA 与 client hints 自洽）；CDP 等价通道能取回 DOM 与执行结果；窗口可见性可切且不触发重排回调 |

## 现状

这是全仓**最贵**的一条，压着三个功能：

1. **CDP 驱动浏览器面板** —— Agent 靠 `CallDevToolsProtocolMethod` 读 DOM、点按钮、取标题；
2. **注入脚本** —— `initialization_script(&shim)` 在任何前端代码之前改写 UA、造 `userAgentData.brands`，免费对话的「使用环境异常」就是靠这个压下去的；`shim.rs` 明确写着「任何要跑本仓前端的窗口都必须注入」；
3. **可见性与渲染生命周期** —— `minimize_freeze.rs` 用 `SetIsVisible(false)` 挡绘制；但注释同时指出它**挡不住排版**，页面照样收回调。

内存面板按 WebView2 的 browser / GPU / network / storage / renderer 五进程分别统计（见 09）。

## 缺口

- 三个能力在 WKWebView / WebKitGTK 上**没有一一对应物**：CDP 是 Chromium 协议，注入时机与 client hints 语义都不同。等于要重建一层「引擎能力适配」，而不是换 API 名。
- `pane.rs` 里拿 `hwnd()` 做位置同步的逻辑，在非 Windows 上整段不成立。

## 备注

- 这一条是「不要把 FerroUI 当壳换掉」的**硬理由**：它全仓 20312 个文件里没有任何 webview 宿主（路径带 `webview` 的只有一张图库预览图），换过去等于把这块从零重写。
- 需求背景：T-060v3（`SetIsVisible`）、T-247（pane 崩溃判定）、T-256（浏览器超时定位）。

## t3-iter-8 追加：一条能力边界（2026-11-19）

**「这个 pane 有没有一发导航在飞」—— 当前链路拿不到。** 这不是漏写，是宿主机制：

- 壳把 `did-start-loading` 挂在 Tauri `on_page_load(Started)`（`pane/create.rs:136-139`），
  WebView2 在「TCP SYN 无应答」这类挂起导航里，有东西可渲染之前**不触发**它 ——
  实测 `10.255.255.1:8123` 从导航开始到 5130ms 才来第一发 `did-start-loading`。
- 因此渲染层 store 的 `browserLoading`、shim 侧的 `pane:event` 副产物，在同一时刻
  都会说「没在加载」。拿它们判「能不能截图」会把挂起说成已加载完（给上一帧假图）。
- 真要这个事实，只能在 `on_navigation`（= `NavigationStarting`，这条一定发）记
  per-pane `inFlight`，`NavigationCompleted` / `NavigationAborted` 清掉，再从
  `pane:nav-state` 透出。属壳改动，留下一迭代。
- 证据：`scripts/probes/t410b-pane-loading.js` 的事件时间线；推理链见
  `docs/plans/t3-iter-8/requirements/T-410.md` §11.6。

## t3-iter-22 追加：可见性判定对宿主层遮罩敏感（2026-12-09）

**一条容易踩的陷阱**：shim 判「pane 可见」用的是 `document.elementFromPoint(中心点)`，
盖在上面的不是它自己就判不可见（`src/tauri/shim/api-shim.js:1418-1427`）→ 发
`pane:set-visible{false}` → `pane.rs:142-147` 真的 `wv.hide()`。

- 后果：**任何盖在面板上的宿主层遮罩都会把原生子 WebView 灭掉**。右栅拖动时自挂在
  `fixed inset-0` 的「防误选遮罩」就是这个下场 —— 拖动全程浏览器消失，松手才回来（T-621）。
- 结论：需要「拖动中禁选 / 换光标」时，用 `document.body` 的 `cursor` + `userSelect`，
  **不要拿全屏 DOM 遮罩挡**。原生 HWND 本来也挡不住，遮罩唯一实际效果就是把自己判成被盖住。
- 同类风险点：任何模态层（弹窗、浮层、加载蒙层）若与 pane 区域重叠，都可能触发同一误判。
