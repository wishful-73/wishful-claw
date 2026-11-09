# w3-iter-3 需求清单

> 拆分于 2026-11-09 09:30。来源 = **T-173 全量功能审查**（`docs/tauri-parity-audit.md`）
> + **T-152 拆分**（三个独立窗口未迁移）+ **T-158 / T-163 存量待搬项**。
> 本文件只列清单与依据，刀序见 [plan.md](plan.md)。

## 一、本迭代实施（6 条）

| 编号 | 标题 | 现状 / 依据 | 正文 |
|---|---|---|---|
| **T-174** | **剪贴板增强：轮询捕获 + 历史 + 弹出窗口** | T-152 拆出。主仓 `clipboard-enhancer.ts` 656 行 / 12 通道，本仓只有 `clipboard:read-image` / `write-image` 两条（且是给聊天窗「复制图片」用的，不是历史面板）。三个窗口在 Rust 壳里连创建代码都没有。**2026-11-09 实测** `clipboard:get-config` / `get-history` 均抛「壳侧没有实现」。`arboard` 已在 `Cargo.toml` 且 `clipboard.rs` 在用 ⇒ 无外部依赖 | [requirements/T-174.md](requirements/T-174.md) |
| **T-175** | **快捷启动：应用索引 + 全局快捷键 + 弹出窗口** | T-152 拆出。主仓 `quick-launcher.ts` + `quick-launcher/` 3 文件，20 条通道，本仓 0 条。渲染层 `src/renderer/src/launcher/main.tsx` 完整存在、vite 多页入口已配（`vite.renderer.config.mts:55`），**缺的只是壳侧建窗 + 应用数据**。需引入 `tauri-plugin-global-shortcut`（本仓尚未有） | [requirements/T-175.md](requirements/T-175.md) |
| **T-176** | **文件搜索：`es.exe` 探测 + 查询 + 弹出窗口** | T-152 拆出。主仓 `quick-launcher/file-search.ts` 278 行 + `lib/everything-search.ts` 378 行，8 条通道，本仓 0 条。走 Everything 的 `es.exe` 命令行，`std::process::Command` 即可，**不需要 FFI**。难点在 exe 探测与未安装时的降级提示 | [requirements/T-176.md](requirements/T-176.md) |
| **T-177** | **`main-window:*` 2 条 + `hideWindowOnLaunch` 真落地** | T-152 拆出。`ShortcutsPanel.tsx:34,52` 调 `main-window:get-config` / `update-config` 两条，壳侧零实现。**顺带收 `login_item.rs` 挂的债**：现在开机自启只写裸 exe 路径，`--hidden` 没做，`hideWindowOnLaunch` 存了但没人读 | [requirements/T-177.md](requirements/T-177.md) |
| **T-178** | **MCP 运行时：12 条通道 + 子进程连接管理** | T-173 §5.2 复核、T-158 / T-163 已登记为待搬项。`mcp.rs`（558 行）只有配置层 4 条（add/list/remove/update），主仓 `ipc/mcp-handlers.ts` 共 **16 条** ⇒ **缺 12 条运行时**。**比「设置页连不上」严重得多**：`AgentRuntimeMcpExecutor.cs` 明写 worker 不自己连 MCP server，靠 reverse-request 让壳调 `mcp:call-tool` / `read-resource` ⇒ 壳没实现 = agent 的 `mcp__*` 工具全部失败。需架构决策：Rust 直写 vs 照渠道走 sidecar | [requirements/T-178.md](requirements/T-178.md) |
| **T-179** | **零调用方通道收尾：`plugin-view` 3 条 + `plugin:sessions:list-all`** | T-173 §5.1。`plugin_view.rs` 只实现了 `plugin-view:open`，同族 `list` / `close` / `status` 没有；`plugin:sessions:list-all` 也没有。**四条都零调用方**，当前不影响任何功能，属「登记了却没实现」的账。做多窗口时一起收 | [requirements/T-179.md](requirements/T-179.md) |

## 二、挂账（不占刀序）

| 编号 | 标题 | 状态 | 为什么不排期 |
|---|---|---|---|
| T-046 | 单会话图片总量无上限（`_wireConversation` 只增不减） | **继续挂账** | T-128 复测「反复截图推 2-4G」复现不出来（40 轮截图 heap 净 -0.1 MB），先不给自己造需求 |
| T-026 | 首屏 chunk 巨型单文件治理 | **继续挂账** | T-172 把 target 钉到 chrome110 后首屏闭包 5.035 MB，仍有压缩空间但收益小 |
| — | 长挂机 LOH 是否重新堆积 | **待观测** | 需要真实长挂机样本，无法在测试里造 |
| — | T-040 闲置淘汰（2 小时 + 上限 8 条）是否真触发 | **待观测** | 同上 |
| — | 主窗口 renderer 556 MB 未定性 | **待采样** | 需要采样曲线，不能猜 |
| — | S-247 同病 4 处（`search-dialog.tsx:47`、`recent-sessions.ts:7`、`DispatchDialog.tsx:54`、`TaskDetailPane.tsx:47`） | **挂账** | 订阅方式问题，改动面横跨 4 个组件，且当前未观察到实际影响 |

## 三、明确不实施

| 项 | 原因 |
|---|---|
| `ssh:*` 28 条 | 本仓无 SSH 面板 UI 入口 |
| `terminal:*` 5 条 | 需 `portable-pty` 重写 PTY 会话层，独立大工程 |
| 微信扫码登录（T-160 剩余部分） | sidecar 无 `BrowserWindow.capturePage` 等价物 |
| `browser:clear-cookies` / `import-cookies` / `set-device` | WebView2 的 `<webview>` 协议不支持，壳技术栈先天差异 |

## 四、w3-iter-1 移交说明

本迭代**不搬运** w3-iter-1 的需求单。T-064 ~ T-173 全部留在
`docs/plans/iter-w3-1/requirements/`，链接不动 —— 搬移会让已写进 changelog、
commit message 和其它需求单里的相对链接全部失效。

已交付的 24 条（含 T-173）状态见各自需求单顶部；未交付项已在上面 §二 / §三 逐条列出。
