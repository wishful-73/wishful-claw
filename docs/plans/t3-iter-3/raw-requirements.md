# t3-iter-3 需求清单

> 拆分于 2026-11-09 09:30。来源 = **T-173 全量功能审查**（`docs/tauri-parity-audit.md`）
> + **T-152 拆分**（三个独立窗口未迁移）+ **T-158 / T-163 存量待搬项**。
> **2026-11-09 10:48 追加**：t3-iter-1 的 4 条未完成需求已移交本迭代（见 §四）。
> 本文件只列清单与依据，刀序见 [plan.md](./plan.md)。

## 一、本迭代实施（6 条）

| 编号 | 标题 | 现状 / 依据 | 正文 |
|---|---|---|---|
| **T-174** | **剪贴板增强：轮询捕获 + 历史 + 弹出窗口** | T-152 拆出。主仓 `clipboard-enhancer.ts` 656 行 / 12 通道，本仓只有 `clipboard:read-image` / `write-image` 两条（且是给聊天窗「复制图片」用的，不是历史面板）。三个窗口在 Rust 壳里连创建代码都没有。**2026-11-09 实测** `clipboard:get-config` / `get-history` 均抛「壳侧没有实现」。`arboard` 已在 `Cargo.toml` 且 `clipboard.rs` 在用 ⇒ 无外部依赖 | [requirements/T-174.md](./requirements/T-174.md) |
| **T-175** | **快捷启动：应用索引 + 全局快捷键 + 弹出窗口** | T-152 拆出。主仓 `quick-launcher.ts` + `quick-launcher/` 3 文件，20 条通道，本仓 0 条。渲染层 `src/renderer/src/launcher/main.tsx` 完整存在、vite 多页入口已配（`vite.renderer.config.mts:55`），**缺的只是壳侧建窗 + 应用数据**。需引入 `tauri-plugin-global-shortcut`（本仓尚未有） | [requirements/T-175.md](./requirements/T-175.md) |
| **T-176** | **文件搜索：`es.exe` 探测 + 查询 + 弹出窗口** | T-152 拆出。主仓 `quick-launcher/file-search.ts` 278 行 + `lib/everything-search.ts` 378 行，8 条通道，本仓 0 条。走 Everything 的 `es.exe` 命令行，`std::process::Command` 即可，**不需要 FFI**。难点在 exe 探测与未安装时的降级提示 | [requirements/T-176.md](./requirements/T-176.md) |
| **T-177** | **`main-window:*` 2 条 + `hideWindowOnLaunch` 真落地** | T-152 拆出。`ShortcutsPanel.tsx:34,52` 调 `main-window:get-config` / `update-config` 两条，壳侧零实现。**顺带收 `login_item.rs` 挂的债**：现在开机自启只写裸 exe 路径，`--hidden` 没做，`hideWindowOnLaunch` 存了但没人读 | [requirements/T-177.md](./requirements/T-177.md) |
| **T-178** | **MCP 运行时：12 条通道 + 子进程连接管理** | T-173 §5.2 复核、T-158 / T-163 已登记为待搬项。`mcp.rs`（558 行）只有配置层 4 条（add/list/remove/update），主仓 `ipc/mcp-handlers.ts` 共 **16 条** ⇒ **缺 12 条运行时**。**比「设置页连不上」严重得多**：`AgentRuntimeMcpExecutor.cs` 明写 worker 不自己连 MCP server，靠 reverse-request 让壳调 `mcp:call-tool` / `read-resource` ⇒ 壳没实现 = agent 的 `mcp__*` 工具全部失败。需架构决策：Rust 直写 vs 照渠道走 sidecar | [requirements/T-178.md](./requirements/T-178.md) |
| **T-179** | **零调用方通道收尾：`plugin-view` 3 条 + `plugin:sessions:list-all`** | T-173 §5.1。`plugin_view.rs` 只实现了 `plugin-view:open`，同族 `list` / `close` / `status` 没有；`plugin:sessions:list-all` 也没有。**四条都零调用方**，当前不影响任何功能，属「登记了却没实现」的账。做多窗口时一起收 | [requirements/T-179.md](./requirements/T-179.md) |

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
| ~~微信扫码登录（T-160 剩余部分）~~ | **已解决（2026-11-09，T-183）**。不走截图，用 `qrcode` 包把原始内容串画成 PNG |
| `browser:clear-cookies` / `import-cookies` / `set-device` | WebView2 的 `<webview>` 协议不支持，壳技术栈先天差异 |

## 四、从 t3-iter-1 移交（4 条，2026-11-09 10:48）

t3-iter-1 共 47 份需求单，其中 43 份已交付并留在原目录（链接不动，避免 changelog / commit
message 里的相对路径失效）。**真正没做完的 4 条已实体搬迁到本目录**，正文未改动。

| 编号 | 标题 | 移交时状态 | 剩余工作 | 正文 |
|---|---|---|---|---|
| **T-158** | 壳侧 IPC 待办盘点：45 条该搬 | 盘点完成，**待逐条搬** | 45 条通道按清单搬进 Rust 壳。这是**工作量最大的一条**，且是 T-160/161/162 的上游 | [requirements/T-158.md](./requirements/T-158.md) |
| **T-160** | 反向链路 14 条渠道工具 | 代码完成，sidecar 已验证，**真机待渠道配置** | 需真实渠道（飞书/企微等）配置后才能验多媒体 / @提及 / 加急 / 多维表格 | [requirements/T-160.md](./requirements/T-160.md) |
| **T-161** | 反向路由 `cron:*` 4 条 | 代码完成，单测通过，**真机待验** | 真机跑一次定时任务增删改查 | [requirements/T-161.md](./requirements/T-161.md) |
| **T-162** | 反向 `image:generate` | 代码完成，mock 已验证，**真 key 未验** | 配真 API key 生一张图 | [requirements/T-162.md](./requirements/T-162.md) |

**为什么搬**：主仓仍在推进 v3-iter-* 新迭代，t3-iter-1 已封板。把未完成项留在已封板迭代里，
下一次回溯「还有什么没做」必然漏掉。搬过来之后本迭代的清单就是**唯一的未完成集合**。

**注意三者的状态含义不同**：T-160/161/162 是「代码写完了，只差真机验收」，不是「没开工」。
排期时不要和 §一 里完全没动的 T-174~T-179 混为一谈 —— 那三条成本是「配环境 + 点一遍」，
而非「写实现」。

已交付的 43 条状态见各自需求单顶部（仍在 `docs/plans/t3-iter-1/requirements/`）。

## 四之二、真机反馈（2 条，2026-11-10 10:15）

用户在本机跑 dev 壳时报出来的两个问题。**登记时已定位到代码级根因**，
不是「待排查」—— 详见各自需求单。

| 编号 | 标题 | 现状 / 依据 | 正文 |
|---|---|---|---|
| **T-223** | **执行中排队发送：图片被丢弃** | 队列有两条入队路径：`use-chat-actions.ts:120` 带 `images`，`chat-store/index.ts:284` **不带**。后者把 `params.messages` 的文本块反推成 `userText`，图片块在那一步被过滤。且面板 `queued-messages-panel.tsx` 只读 `msg.text`、从不读 `msg.images` ⇒ **丢了看图看不出来**。待确认：`rawParams` 出队重放是否仍带图（决定 P0/P1） | [requirements/T-223.md](./requirements/T-223.md) |
| **T-224** | **「停止进程」点了没反应** | `shell/abort` 在 worker 侧要抢 `dispatchSlots`（`LocalIpcWorkerServer.cs:236`），而它要杀的进程正占着槽位 ⇒ **中止信号排队等死锁**。`worker/cancel` 有 `:197` 旁路，`shell/abort` 没有。附带：`process:*` 五条通道壳/worker/sidecar **三端零实现**，后台进程管理整块是死的 | [requirements/T-224.md](./requirements/T-224.md) |
## 四之三、全面分析复核（3 条，2026-11-10 12:10）

对运行中的 dev 壳（PID 10008 / CDP 9334）逐条打了 333 个声明通道，
再把 72 条真缺口与「有没有真实调用方」交叉。**结论：只有 11 条有调用方**，
另外 61 条是零调用方死名字。以下三条是复核过程本身挖出来的欠账。

详见 [project-analysis-2026-11-10.md](../../../project-analysis-2026-11-10.md)。

| 编号 | 标题 | 现状 / 依据 | 正文 |
|---|---|---|---|
| **T-226** | **`commands:load` 整链缺失：斜杠命令打不开，且静默失败** | 三端零实现：`bridge.rs` 只有 `:769` 的 `commands:list` 兜底（返回 `[]`），**`commands:load` 连兜底都没有**；`src/runtime` 全树零匹配；sidecar 也没有。`command-loader.ts:49-53` 把异常与「畸形结果」统一吞成 `Command "${name}" not found` ⇒ **功能没实现伪装成用户打错了**。`listCommands()` 的 `catch { return [] }` 让空列表看起来像「还没建过命令」 | [requirements/T-226.md](./requirements/T-226.md) |
| **T-227** | **61 条零调用方死通道：登记了、三端没实现、界面也不调** | 72 条真缺口里 61 条在全仓 775 个 `.ts/.tsx` 里**零调用点**。分布：`souls:*` 6、`sync:*` 7、`plugin:sessions:*` 7、`plugin:stream:*` 4、`plugin:feishu:*` 12、`plugin:weixin:*` 2、`commands:manage-*` 4、`agents:manage-*` 3、其余 16。**补了没有 UI 能触发，删了不影响任何操作**。特别提醒：`shell:exec` 也在此列 —— 真正的 shell 执行走 agent 工具链，不是这条 | [requirements/T-227.md](./requirements/T-227.md) |
| **T-228** | **两个 IPC 缺口量具判据失效：一个半盲、一个指向已删目录** | ① `ipc-runtime-gap.mjs` 只扫 `src/runtime` 的 C# `Register()`（`:140-178`），**全文零处 `sidecar`** ⇒ `ssh/*`(45) 与 `terminal/*`(9) 在 sidecar 里实现，被判成「能力不存在」X 类；且壳侧占位返回（如 `commands:list => []`）不产日志，**它永远看不见**。② `ipc-main-coverage.mjs:63` 扫 `src/main`，该目录随 Electron 退场**已删除** ⇒ ENOENT 直接崩，脚本已完全不可用但还挂着 | [requirements/T-228.md](./requirements/T-228.md) |

### 口径校正（推翻旧文档）

`docs/project-analysis-2026-11-09.md` §0 写的「204 / 365 = 55.9%，缺口 161（46 条有真实调用方）」
**口径错**。按渲染层实际声明的 333 条重算：**193 条有正常响应 = 58.0%**，
真 invoke 缺口 72 条，**有调用方的只有 11 条**。旧数字高估约 4 倍。已在旧文档就地加勘误。

同一份旧文档还有一处**事实错误**：称「`ssh:*` 28 条无入口 / 本仓没有 SSH 面板和终端面板」。
实际 `SshPanel.tsx` / `SshConnectionDialog.tsx` / `AgentSshTerminal.tsx` / `BottomTerminalDock.tsx`
**组件全在**；SSH 侧报错是 `id is required` / `Connection not found`（参数问题），
不是通道缺失。**SSH 真缺只有 4 条**。误判根因：探针用了斜杠式 `ssh/connection/list`
而非冒号式 `ssh:connection:list`，把「方法名写错」当成「功能缺失」。

## 四点五、从主仓同步（2026-11-11 下午）

主仓 11-09 ~ 11-11 的提交逐个核过，**能跟的只有 3 条**：本仓没有 Electron 主进程，
渠道工具线整个没迁，语音出站缺真凭据 ⇒ S-352 / S-354 / S-355 那几刀**跟不了**。

| 编号 | 标题 | 状态 | 来源 | 正文 |
|---|---|---|---|---|
| **T-259** | token 单位 `G` → `B`（Billion 不是 Giga） | ✅ **已实施** | 主仓 `d85053d2`（S-358） | [requirements/T-259.md](./requirements/T-259.md) |
| **T-260** | 自动挑选服务商 / 模型必须已启用 | ✅ **已实施，待真机验收** | 主仓 `924e76f2`（S-359） | [requirements/T-260.md](./requirements/T-260.md) |
| **T-261** | 出站媒体读源加固 + 凭据路径黑名单 | ✅ **已实施，待真机验收** | 主仓 `a0b14c2c` / `ebe049fd`（S-355 D-6/D-7） | [requirements/T-261.md](./requirements/T-261.md) |

**T-259**：十亿级 token 原先显示 `1.13G`，中文 UI 里 `G` 读作 GB 存储，
AI 行业惯例是 `M` / `B` / `T`。一个字符，换算与精度逻辑零改动。

**T-260**：本仓有**和主仓完全相同的 bug** —— `ensureBuiltinPresets` 的挑选用
`requiresApiKey === false || !!apiKey`，完全不看 `enabled`。内置投影默认
`enabled: false`、ollama 免 key 且排第 6 ⇒ **空配置启动必中**；
落盘后 `activeExists` 恒真 ⇒ 永久钉死。判据收敛成 `provider-materialization.ts`
的四份纯函数，四处调用点统一。

**T-261**：`readBinarySource` 原状是「无上界 + 无超时 + 同步读」，且 `source` 零校验。
渠道会话里这批文件工具**免审批** ⇒ 群里有人说句话就能把 `~/.ssh/id_rsa` 当图片发出去。
补 30 MB 上界 / 60 s 超时 / 异步读 / 凭据黑名单。**这条属内存线** ——
`ChannelSendFile` 语义就是「任意文件」，几百 MB 会直接打在主进程堆上。

**跟不了的**（已逐个核实，非偷懒）：

| 主仓提交 | 为什么跟不了 |
|---|---|
| S-352 / S-354 刀 1~3 | 本仓**没有** `src/main/channels/channel-media.ts` / `channel-media-source.ts`；渲染层零渠道工具线；缺 `ChannelSendAudio` / `FeishuSendAudio` / `WeixinSendAudio`（依赖飞书 opus、微信 silk **真凭据**，盲改等于交假功能） |
| S-356 工具参数一致性 | 只剩 `ChannelSendFile` schema 里的 `fileType` 不生效这一条可动，随渠道线一起做 |

## 五、长期观察（不排期，条件满足才启动）
| 编号 | 标题 | 状态 | 为什么挂着 | 正文 |
|---|---|---|---|---|
| **T-204** | 文件搜索换开源内核（摆脱 Everything 闭源寄生） | **⏸ 长期观察** | Everything 本体闭源、`es.exe` 只是查询客户端；GitHub 已有候选（Lertaro / SwiftList / SearchPC / bettergrep），但全部 2026 年新建、无一年以上维护记录，形态也不合（整包 WPF 应用，不是可嵌入库）。**判据写死在需求单里**：可嵌入形态 + 一年以上维护 + 能报索引进度，三条同时满足才启动 | [requirements/T-204.md](./requirements/T-204.md) |
| **T-205** | 抖音作为教程内容数据源（搜索 + 视频转文字） | **⏸ 长期观察（用户指示「暂时先登记」）** | 技术已可行 —— MCP 运行时（T-178）与 Skill 系统都验过了，接现成数据源零架构改动。卡的是**合规**：抖音 ToS 禁止未授权抓取、视频有版权、转文字进知识库等于本地复制一份。候选里只有 `Evil0ctal/Douyin_TikTok_Download_API`（4 年维护 + Apache-2.0 + 自带 MCP + 离线 ASR）过了成熟度门槛 | [requirements/T-205.md](./requirements/T-205.md) |

**这条不是 bug 挂账，是外部条件等待。** 用户的机器装了 Everything，搜索现在是可用的；
只有当「装给别人用」时缺内核才变成硬伤。期间只要守住一件事：
`es.exe` 的调用必须继续集中在 `src/tauri/src/launcher/file_search/` 一层，
渲染层只认 `file-search:*` 的结果与相位枚举 —— 将来换内核才只改一层。
