# w3-iter-3 变更日志

> 本迭代从 2026-11-09 起。此前的日志在 [`../iter-w3-1/changelog.md`](../iter-w3-1/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。

---

## 09:30 开迭代：w3-iter-3 立项

w3-iter-1 从 11-05 用到 11-09，装了 47 个需求单、1039 行 changelog，
而 `plan.md` 还停在「三刀全部交付（2026-11-05）」—— 迭代早该收口，
`raw-requirements.md` 也停在 T-066 没再动过。清单与实际交付脱节，这是用户点出的「乱」。

本迭代范围来自 T-173 全量审查：

- 六条主链（聊天 / 会话 / 记忆 / Skill / 插件 / 渠道）**全通**
- 缺口集中在四个地方，其中三个是「UI 入口全在、点进去是空的」

新建四件套：`plan.md` / `raw-requirements.md` / `changelog.md` / `requirements/`。

**登记 6 条**：

| 编号 | 标题 | 来源 |
|---|---|---|
| T-174 | 剪贴板增强 | T-152 拆 |
| T-175 | 快捷启动 | T-152 拆 |
| T-176 | 文件搜索 | T-152 拆 |
| T-177 | `main-window:*` 2 条 + `hideWindowOnLaunch` | T-152 拆 |
| T-178 | MCP 运行时 4 条 | T-158 / T-163 存量，T-173 复核 |
| T-179 | 零调用方通道收尾 | T-173 §5.1 新发现 |

**「T-152 拆分」这句话得说明白**：T-152（三个独立窗口未迁移）早在 11-08 就登记了，
而且是完整的量化分析。这次拆成四个独立编号不是重新发现，是**给它排期** ——
四个子块的技术栈和风险完全不同（剪贴板无依赖 / 快捷启动要引新插件 / 文件搜索依赖外部软件 /
main-window 牵扯注册表），塞在一张单里没法逐条验收。这与主仓 v3-iter-8 把
S-328 拆成 S-333/334/335/337/338 是同一做法，拆分关系已补记在 T-152 顶部。

## 09:45 T-174 剪贴板增强：两条根因都是「同一进程里开第二个 WebView2」

八步全做完：10 条通道 + 弹出窗口 + 全局快捷键 + 落盘。真正卡住的只有两处，
而且两处都不是业务逻辑写错，是**壳里开第二个 WebView2 窗口时的框架约束**。

### 根因一：`HRESULT(0x8007139F)` —— 一个 data_directory 只能有一套浏览器环境

报错原文 `The group or resource is not in the correct state to perform the requested operation`。
触发条件：主窗口创建时带了 `--remote-debugging-port=9334`，剪贴板面板调
`CreateCoreWebView2EnvironmentWithOptions` 时**没带**，两次参数不一致，WebView2 拒绝复用。

试过并放弃的路子：`OnceLock<ICoreWebView2Environment>` 缓存环境 —— COM 指针不满足
`Send + Sync`，编译不过；tauri 公开的 `Webview` 也没暴露 `environment()`。

采纳：新建 `src/tauri/src/webview_env.rs`，把 browser args 收敛成唯一来源
`additional_browser_args()`，主窗口和面板**调同一个函数、同一个 data_directory**。
`main.rs` 里原来的 `fn cdp_browser_args` 删掉，改调它。

验证：日志里 `0x8007139F` 出现 **0 次**；WebView2 进程组仍是
browser 1 / crashpad 1 / gpu 1 / renderer —— **没有多出一整套**。

### 根因二：面板白屏 —— 没注入 shim、也没给 capability

症状 `nodeCount: 0`、`hasApi: false`，`main.tsx:87` 抛
`TypeError: Cannot read properties of undefined (reading 'invoke')`。

新窗口不会自动继承主窗口的 `initialization_script`，也不会自动进 capability 的 `windows` 列表。
新建 `src/tauri/src/shim.rs` 作为 `window.api` 的唯一构造点（`shim::script(project_dir, is_dev)`），
`main.rs` 和 `clipboard_window.rs` 都调它；`capabilities/default.json` 的
`windows` 改成 `["main", "clipboard"]`，`remote.urls` 从过期的 5173 更正为 5273。

**这个坑的通用性**：以后再加任何独立窗口，两件事必须一起做 ——
① 走 `webview_env::additional_browser_args()`；② 加 `shim::script()` + capability。漏一个就是白屏或报错。

### 实测

| 项 | 结果 |
|---|---|
| `cargo test` | 325 passed / 0 failed / 1 ignored |
| `cargo build` | 通过，仅剩既有 warning（`desktop/input.rs:133`） |
| `clipboard:show` | `{"visible":true}` |
| 面板渲染 | `nodeCount 309` / `textLength 1973` / `hasApi: object` |
| `get-history` | 20 条 |
| `get-config` | accel=`["Ctrl+Shift+F9"]` maxItems=100 |
| `toggle-pin` 往返 | 20/20 |
| `hide` | 生效（返回 null，窗口已隐藏） |

`read-image` 返回 `no-image-entry` **不是缺陷**：历史里全是 text 条目，
看到的 `image` 字样是被当文本复制进来的 JSON 内容。别当 bug 追。

判断依据记一笔：`window.api.projectDirName` 是**字符串属性不是函数**，
断言写成 `projectDirName()` 会误判成「shim 没注入」。

### 顺手修了量具本身

`npm test` 里「守卫:IPC量具自检」失败：分母外「未处理」从 36 降到 28。
定位方式：`git worktree add .wishful-claw/tmp/wt-head HEAD --detach` 跑基线
（HEAD 上 12 通过 / 0 失败），差异正好是本轮新实现的 8 条 `clipboard:*` —— **不是回归**。

缺陷在量具：`scripts/probes/ipc-gap-verify.mjs` 拿「未处理 ≥ 36」当代理指标，
每实现一条通道就会假失败。改成走 `--json` 直接断言
`log:list-files` / `log:read-file` / `log:cleanup` 必须在 `outOfList` 且不在 `outUnhandled`。

**反向验证过**：把新量具拷进 HEAD 副本跑，36 条时同样 15/0 通过。
说明改的是代理指标，**没有放宽判定标准**。

### 门禁

`npm test` **120/120**、`cargo test` **325/325**、两个 tsc 均 exit=0。

## 10:15 全量功能审查（T-180 登记）

产出 `docs/tauri-shell-full-audit-2026-11-09.md`，回答「换 Tauri 壳后以前能用的还能用吗」。

**结论**：六主链（聊天 / 会话、记忆、Skill、插件安装、渠道沟通、设置）实测全通；
辅助窗口三缺二（快捷启动、文件搜索未建窗），MCP 只有配置层、运行时层未验证。

**关键数字（当场重测）**：IPC 覆盖 198/365 = 54.2%，缺口 167 条中 live 46 / dead 121。
主仓 `src/main` 34121 行 vs 本仓 `src/tauri` 23073 行，净差 11000 行 —— 缺口全从这里来。

**审查过程中自找的三次返工，都写进文档了**：

1. 探针把 worker 方法名当 IPC 通道 → 六主链里三条被误判成「全缺」。
2. `benign` 正则把「壳侧没有实现」判成通过 → 26 条探测全绿，实际有硬缺口。
3. 差点把 `main-window:*` 新登记成 T-180，其实早就是 T-177。**开新单前先翻一遍已有编号。**

**探针归位**：`six-chains-runtime.mjs` / `memory-runtime-check.mjs` / `aux-window-runtime.mjs`
从 `.wishful-claw/tmp/`（随时可删）移到 `scripts/probes/`（受版本控制），
三个脚本里被文档引用的旧路径注释一并改掉。
`six-chains-runtime.mjs` 顺手修了自身的软失败漏洞（worker 返回 `{error}` 时原本打勾），
现在 `memory/list` 记为「已知死方法跳过」而不是通过，失败时退出码非 0。

**门禁**：`npm test` 120/120；`tsc -p tsconfig.node.json` 0 错。
`.wishful-claw/tmp` 从 130+ 项清到 5 项。
