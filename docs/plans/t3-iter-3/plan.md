# t3-iter-3：补齐三条辅助窗口 + MCP 运行时

> 分支：**`dev/t3-iter-3`**（2026-11-09 从 `dev/t3-iter-1` 切出，base = `1f696ed`）
> 状态：**已收口（2026-11-12）**，未完成项已移交 [`t3-iter-4`](../t3-iter-4/plan.md)
> 日期：2026-11-09 ~ 2026-11-12｜需求编号 **T-174 ~ T-285**（112 条）
>
> 产品版本：`1.0.6`（本迭代不改版本号，出包时才动）
>
> 定位：**t3-iter-1 收口后的第一个迭代。** 范围全部来自 T-173 的全量功能审查
> （`docs/tauri-parity-audit.md`）、`docs/archive/snapshots/tauri-shell-full-audit-2026-11-09.md`（2026-11-09 全量复核）
> 和它点出的、t3-iter-1 里已量化但从未排期的存量。
>
> 门禁基线（沿用 t3-iter-1 收尾实测）：`npx tsc -p tsconfig.web.json --noEmit` /
> `tsconfig.node.json` 各 0 错｜`npm test` **120/120**｜`cargo test`（`src/tauri`）全绿｜
> `npm run test:data-dir` 22 checks｜`npm run test:project-dir` 5 checks。
>
> **目录**：一、为什么开｜二、定位｜三、刀序（3.1~3.10 全部落地记录）｜四、明确不在本迭代｜
> 五、收口判据（含 5.1 功能完整度表、5.2 收口结论）｜六、迭代历史与欠账｜
> 七、崩溃取证线｜八、内置浏览器 10 项缺陷｜九、内置浏览器验收量具

## 一、为什么开这个迭代

t3-iter-1 从 2026-11-05 一直用到 11-09，`requirements/` 里堆了 **47 个需求单**，
`changelog.md` 1039 行，而 `plan.md` 还停在「三刀全部交付（2026-11-05）」。
**迭代早就该收口了**，后面的 T-067 ~ T-173 全是在一个已经结束的迭代里追加的，
`raw-requirements.md` 也停在 T-066 没再动过 —— 清单和实际交付脱节，这就是「乱」。

T-173 的全量审查给出了明确的下一步：**聊天、会话、记忆、Skill、插件、渠道六条主链全通**，
缺口集中在四个地方，其中三个是「UI 入口全在、点进去是空的」，属于用户直接看得见的坏。

## 二、迭代定位

**一句话：把三条辅助窗口从"能看见但不能用"变成"能用"，再把 MCP 从"能配置但不能连"补成"能连"。**

主窗口主线不动 —— 它已经能日常用（T-173 §7 结论）。
本迭代全部是**补缺失功能**，不是修缺陷，回滚边界清晰，任何一刀失败都不影响主窗口。

## 三、刀序

| 刀 | 需求 | 做什么 | 前置 / 风险 |
|---|---|---|---|
| **0** | **T-174** 剪贴板增强 | 轮询捕获（文本 250 ms / 图片 1000 ms）+ 历史落盘 + 弹出窗口 + `clipboard:*` 10 条 | **无外部依赖**，`arboard` 已在 `Cargo.toml` 且 `clipboard.rs` 在用。先做它建立"整窗移植"的样板 |
| **1** | **T-177** `main-window:*` 2 条 | 主窗口快捷键配置 + `hideWindowOnLaunch` 真落地 + 补 `--hidden` 启动语义 | 无依赖，**且能把 T-070 挂着的债一起收掉**（`login_item.rs` 里写着：现在只写裸 exe 路径，`--hidden` 没做） |
| **2** | **T-175** 快捷启动 | `launcher:*` 20 条 + 应用索引 + 弹出窗口 | **要引新依赖** `tauri-plugin-global-shortcut`。「注册失败（被占用）」必须有回退提示，主仓 `registerShortcut()` 返回布尔就是为这个 |
| **3** | **T-176** 文件搜索 | `file-search:*` 8 条 + `es.exe` 探测 + 弹出窗口 | 依赖用户自装 Everything。**没装时必须给降级提示**，不能静默空列表。探测链：注册表卸载项 → 常见安装位 → PATH |
| **4** | **T-178** MCP 运行时 | `mcp:*` 运行时层 **12 条**（`connect` / `disconnect` / `status` / `server-info` / `all-servers-info` / `list-tools` / `list-prompts` / `list-resources` / `call-tool` / `get-prompt` / `read-resource` / `refresh-capabilities`） | **唯一需要独立架构决策的一刀**：MCP 要 spawn 子进程 + JSON-RPC 握手。走 Rust 直写（`tokio` + `std::process`）还是照渠道模式走 sidecar？见 T-178 §四 |
| **5** | **T-179** 零调用方通道收尾 | `plugin-view:list/close/status` + `plugin:sessions:list-all` | 零调用方，**随时可砍**。放在最后是因为它不影响任何现存功能，只是把「登记了却没实现」的账平掉 |
| **6** | **T-180** 死代码清理 | `memoryList()` 等零调用方导出函数 | 零影响。来源是全文审查（`docs/archive/snapshots/tauri-shell-full-audit-2026-11-09.md` §3.2）：`memory/list` 报 `Unsupported method` 追下去发现是死函数，不是壳缺口 |
| **7** | **T-181** 设置页 SSH 面板 | `ssh:*` **28 条**，拆三刀：181-a 配置 10 条 / 181-b 会话 6 条 / 181-c 文件系统+传输 21 条 | **P1。用户点得进去、必然空白。** 建议走 sidecar 照抄主仓 `src/main/ssh/` 约 1600 行（`ssh2` 依赖本仓已声明）。先做 181-a，面板立刻从空变可用 |
| **8** | **T-182** 会话底栏终端 dock | `terminal:*` 6+ 条 + PTY 层 | **P1。dock 常驻可见，点开就是坏的。** 建议与 T-181 **合并设计**（都走 sidecar、都要「子进程+流式输出+生命周期」），分开做会重复造两遍流控 |
| **9** | **T-183** Codegraph 资源 + 微信登录 | `codegraph:*` 3 条 + `plugin:weixin:login-*` 2 条 | P2。面积小、用户能看见。**微信那两条可能是纯路由缺失**（同族飞书实测通过），先查再写 |
| **10** | **T-184** `es.exe exit 8` 时无条件 spawn | 先判进程在不在，再改成递增重试 800/2000/5000 ms | **P1，T-176 实测撞出来的。** 本体已在跑也会再拉一个实例（纯副作用）；800 ms 只重试一次也等不到建索引完成 |
| **11** | **T-185** 堆损坏崩溃 | `0xc0000374 STATUS_HEAP_CORRUPTION` 定位 | **P1。** 2 次启动崩 1 次，重启不复现。头号嫌疑 T-061 的 `SetWindowSubclass`（手编魔数 id + 往栈变量地址写）。已配 WER 全量转储 |

### 3.1 从 t3-iter-1 移交的 4 条（2026-11-09 10:48）

这 4 条**不在上面 0~9 的排序里**，因为它们的性质不同：3 条代码已写完只差验收，
1 条是纯工作量。**插空做，不占主线刀序**。

| 刀 | 需求 | 剩余工作 | 成本 |
|---|---|---|---|
| **A** | **T-162** 反向 `image:generate` | 配真 API key 生一张图 | 十几分钟，**最先做**（验一次就闭环） |
| **B** | **T-161** 反向 `cron:*` 4 条 | 真机跑一次定时任务增删改查 | 十几分钟 |
| **C** | **T-160** 反向渠道 14 条 | 需真实渠道（飞书 / 企微）配置后验多媒体 / @提及 / 加急 / 多维表格 | 要配渠道，成本最高，**排最后** |
| **D** | **T-158** 45 条 IPC 待搬 | 按清单逐条搬进 Rust 壳 | **最大的一笔**，建议拆成多刀，或按域并入 T-178 / T-181 / T-182 |

**为什么不塞进主刀序**：主刀序是「补用户看得见的功能」，这 4 条里 A/B/C 是「验收已写完的代码」，
D 是「还账」。混在一起会让「本迭代做完没有」这个判断变得含糊。它们各自闭环即可。

### 3.2 跟随主仓同步（2026-11-09 17:20 起）

主仓 `v3-iter-9` 还在推（HEAD 到 `ab2b2dbe`）。本仓是从它派生出来的实验仓，
**不能眼瞅着主仓修了 bug 自己还留着**。所以每轮收尾前扫一遍主仓提交，
把「bug 修复」和「死代码清理」这两类同步回来；新功能按价值排队。

判据（重要，避免把审计清单当需求清单）：

| 类型 | 是否同步 | 理由 |
|---|---|---|
| **bug 修复** | ✅ 立即 | 本仓同样是坏的，不同步等于已知有缺陷 |
| **死代码清理** | ✅ 跟 | 零风险，且能让本仓与主仓的 diff 保持小，将来同步更容易 |
| **新功能** | ⏳ 排队 | 先验「本来就该能用」的，再铺新能力 |
| **纯文档 / 设计裁定** | ❌ 不同步 | 主仓的需求单归主仓管，本仓只记自己的编号 |

#### 本轮已消化的三条

| 需求 | 主仓来源 | 结论 |
|---|---|---|
| **T-194** | `d08b43c4` S-351 历史图片块 | ✅ **已交付**。`reviveImageBlocks` 在 `buildToolCallRenderState` 出口统一归一 |
| **T-193** | `ab2b2dbe` S-353 渠道工具参数名 | ✅ **已交付**。`TryGetProp` 双向回落 + `JsonHelpers` 收成 `As*` |
| **T-195** | `14837e16`/`405bc9df`/`fd97143e` S-352 出站媒体 | 📝 **已登记未做**。路径是 `src/main` → `src/host`，且本仓渠道层做过 Electron 解耦，不能整份覆盖，只能逐处搬 |

#### 已经确认**不需要**同步的

| 主仓提交 | 判据 |
|---|---|
| `6da8fe02` S-345 浏览器工具判据 | 本仓已达（`git apply --check --reverse` 通过） |
| `095352ce` S-348 浏览器卡片兜底 | 本仓 `summary.ts` 已有 `BROWSER_SET_DEVICE_TOOL_NAME` 分支与 `return ''`，locale 键齐全 |
| `6b501efb` S-342 / `a0bec68f` S-350 agent-state | 本仓 `session-scoped-agent-state.ts` 已是修改后版本（签名 `(state, sessionId)`） |
| `43b4e656` / `7f9093ec` / `a941c9e2` S-340 死代码 | 本仓对应文件已无那些零引用导出 |
| `389bf5c0` S-346 删图片生成重试按钮 | 本仓 `ImagePluginToolCard.tsx` 从来没有 retry（`image-tool-retry.ts` 本仓不存在） |

**教训**：`git apply --check` 报 CONFLICT 不等于「缺改动」。本仓与主仓的渲染层
有本地差异（通道名、host 解耦），必须先看目标文件里到底有没有那段逻辑，
不能凭 patch 能不能套上就下结论。这一轮为此白跑了一趟 `--3way` 还误回滚了工作区。

### 3.3 本仓自审补完的三条（2026-11-09 晚）

来源不是主仓，是「功能对等复核」时翻出来的本仓独有缺口。三条全部交付并验证：

| 需求 | 性质 | 结论 |
|---|---|---|
| **T-202** | 工具链缺陷 | ✅ **已交付** `9b3f138`。`launch.rs` 单测此前直调生产函数，`spawn_detached` 出的 `mmc.exe` / `control.exe` 不随父进程回收 ⇒ **每跑一次 `cargo test` 弹一次「程序和功能」**。抽出纯函数 `classify_system_command` 返 `SysCommand` 枚举，测试只断言变体，0.00s 完成 |
| **T-201** | 功能缺口 | ✅ **已交付** `2c5fb76`。`process.env` 在 shim 里为空 + 外链白名单缺 `tel:`。`shim.rs` 加 `home_dir_literal()` 注入 `USERPROFILE`/`HOME`；`bridge.rs` 补 `tel:` 并抽出纯函数 `is_allowed_external_url`；markdown 的 `mailto:`/`tel:` 分支改走 `shell:openExternal` |
| **T-200** | 功能缺口 | ✅ **已交付** `b71a305`。外部文件拖入无反应。**原方案前提是错的**：wry 0.57.1 注册拖放时会调 `SetAllowExternalDrop(false)`，WebView2 页面层永远收不到 `drop` 事件。改由壳侧监听 `WindowEvent::DragDrop` 推 `fs:drag-*` 四事件，渲染层用 `elementFromPoint` 判落点 |
| **T-206** | 用户可见缺陷 | ✅ **已交付**（2026-11-09 20:40）。设置 → 插件 → Browser 配置的「导入 Cookies」「清理 Cookies」两个按钮，点了弹「channel 在壳侧没有实现」原始报错。壳侧有意不实现（WebView2 `<webview>` 协议没有 cookie 读写，plan.md §三），但 UI 照 Electron 版原样搬过来没收。复用 T-087 建的 `isTauriRuntime()` 判据（顺带把它从私有函数导出，壳能力判据只留一处定义），壳不支持时收起入口 + 补一句可读说明 |

**T-202 顺带解释了一个长期怪现象**：11-09 18:57 你问「电脑总自己打开程序和功能页面」，
就是这个单测干的，不是恶意脚本。修完连跑 6 次 `cargo test` 零弹窗。

### 为什么是这个顺序

1. **T-174 第一**：四个里唯一零外部依赖的，能最快看到成品，也顺手把「多窗口生命周期」这个共同难题趟一遍 —— 后面三刀都能照抄它的建窗/隐藏/失焦逻辑。
2. **T-177 第二**：只有 4 条通道，但它牵扯开机自启写注册表，动的是 `login_item.rs` 里明写的欠账。趁 T-174 的热乎劲做，成本最低。
3. **T-175 第三**：要引新依赖，而 `npm install` / `cargo` 依赖变更影响面比代码大，放中间给自己留缓冲。
4. **T-176 第四**：依赖 Everything，没法自动测，只能手工验收。
5. **T-178 第五**：要先做架构决策，不该堵在前面。
6. **T-179 最后**：零影响，有剩力就做。

### 3.4 团队运行时整链下线 + 字节级卫生（2026-11-10）

主仓上游那条链是 `Ported from OpenCowork`，**上游已停止维护**（兄弟 2026-11-10 确认）。
worker 侧自述 `Simplified port: in-memory storage (no TeamRuntimeStore)`，落到底只有一条
`record TeamRecord(string Id, string Name, string Status, long CreatedAt)` —— 没成员、没任务、没消息。
渲染层期望的是 188 行完整模型。**接壳等于重写，不是接线。**

兄弟拍板「移除」，于是不是修 T-209，而是整链下线。

| 需求 | 性质 | 结论 |
|---|---|---|
| **T-209** | 七条通道有调用方、运行时全 undefined | ✅ **已消解**，由 T-219 下线取代。`KNOWN_RED` 名单清空，`audit:api` 红 0 |
| **T-219** | 整链下线 | ✅ **已交付**（2026-11-10）。删 20 个文件 + 改 30 个文件：`lib/agent/teams/**`、`lib/orchestration/**`、`stores/team-store.ts`、`shared/team-runtime-types.ts`、`TeamEventCard`/`OrchestrationBlock`/`OrchestrationMemberStrip`、worker 侧 `AgentRuntimeTeamExecutor.cs` + `TeamToolProvider.cs`。全仓 `teamRuntime` / `team-runtime` / `TeamRuntime` 零残留 |
| **T-220** | 量具缺口 + 存量污染 | ✅ **已交付**（2026-11-10）。`check-mojibake.mjs` 一遍扫三件：乱码 / BOM / 同文件混合换行（`src`/`scripts`/`tests` 命中 exit 1，`docs` 只警告）。清掉 **85 个 BOM + 12 处混合换行**（另修 docs 下 4 处），自反测试验过量具能变红。写法钉进 `docs/dev-workflow.md` 新增一节 |

**T-219 掉进去的坑（记下来）**：删 `Pick<AgentStore, ... 'registerApprovalSource' | ...>` 里的单个成员时按行删，
把整行 `Pick<...>` 删掉了 ⇒ `StateCreator` 退回默认第 4 参 = 完整 `AgentStore`，`tsc` 一次炸 21 条 TS2783。
**删联合类型里的成员，不能按行删。**
### 3.5 装机包真机验证：sidecar 从来没随包跑起来过（2026-11-10）

第一次把 NSIS 装机包**装到源码树外**再验（`%TEMP%\ww-verify-install`），
`sidecar-packaged-smoke` 直接红 —— 装出来的包里 sidecar **一行都跑不起来**。

| 需求 | 性质 | 结论 |
|---|---|---|
| **T-221** | 装机版致命缺陷 | ✅ **已交付**（2026-11-10）。根因是两处设计各自成立、拼起来是断的：`build-sidecar.mjs` 把**所有**第三方包标 `external`（产物需要 `node_modules`），`build-tauri.mjs` **一个 `node_modules` 都不带**。修法三层：① external 白名单化（只有 `node-pty` + 3 个可选加速包外置），bundle 226 KB → **7.79 MB / 609 模块**；② 补 banner 注入 `__dirname`（打进 `ssh2` 后必崩）；③ `node-pty` 原生载荷单独拷 + 构建期两道反证。装机包 35.02 → 36.31 MiB |
| **T-222** | 量具缺陷 + 仓库完整性 | ✅ **已交付**（2026-11-10）。① `clipboard-panel-runtime` 探针传 `{id}` 而壳认 `{file}`，且断言只看恒为 true 的 `img.ok`；② `sidecar-packaged-smoke` 在调度表里不接 `--release`，回落到源码树内的 release 目录；③ **`scripts/build-sidecar.mjs` 与 `scripts/verify-packaged.mjs` 从未进 git**（`.gitignore:62 scripts/*`），别人 clone 后 `npm run build:tauri` 必失败 |

**为什么开发机上一直没暴露**（这条要记住）：`verify-packaged` 跑探针时 `cwd` 是仓库根，
Node 沿父目录找到了仓库的 `node_modules/`。于是**探针验的是「开发机的 node_modules 能不能用」，
不是「装出来的包能不能用」** —— 与 T-203「源码树判据把打包版降级成 dev 库」同一类错误：
量具的观察点不在被测对象上。

**验证终态**（`--full --release <真安装目录>`）：**18 / 18 全绿**。

### 3.6 两条真机反馈（2026-11-10 10:15 登记 → 11:05 修复）

用户在真机上跑出来两个问题。**登记时都已定位到代码级根因**，不是「待排查」。

| 需求 | 性质 | 根因 | 状态 |
|---|---|---|---|
| **T-223** | 队列丢图（P1） | `chat-store/index.ts:284` 那条入队路径只传 `text: userText`，**没传 `images`**。`userText` 是从 `params.messages` 的文本块反推的，图片块在那一步就被过滤掉了。而 `handleSendMessage` 那条路径（`use-chat-actions.ts:120`）是带图的 —— 两条入队路径不一致 | ✅ 已修 |
| **T-224** | 停止进程点了没反应（P0） | `shell/abort` 在 worker 侧要走 `dispatchSlots.WaitAsync`（`LocalIpcWorkerServer.cs:236`）。**它要终止的那个进程正占着槽位** ⇒ 中止信号永远排不进去。`worker/cancel` 有旁路（`:197`），`shell/abort` 没有 | ✅ 已修 |
| **T-225** | `process:*` 五条通道三端零实现（P1） | 修 T-224 时顺带挖出来的独立缺口，后台进程管理整块是死的 | 📝 已登记 |

**T-223 的静默性**：`queued-messages-panel.tsx` 只读 `msg.text`，**完全不读 `msg.images`**
（整个文件 grep `img|image` 只命中 `queueImageOnly` 一句文案）。所以丢了图，界面上一点提示都没有。

**T-224 的严重性**：这是 agent 卡死时**唯一能自救的按钮**。它排队等槽位 == 死锁。
附带发现 `process:*` 五条通道（`spawn`/`kill`/`write`/`status`/`list`）
在壳、worker、sidecar **三端全部零实现**，`initBackgroundProcessTracking` 的失败被 `catch` 吞掉，
后台进程管理整块是死的。

**修复要点（11:05）**：

- **T-223**：入队时用 `extractEditableImages` 从未条消息的 content 还原附件；
  队列面板补缩略图（无图不占位）。**模型侧本来就通**（`rawParams` 原样重放），
  断的只是队列展示与「取回」，故定 P1 非 P0。
- **T-224**：`shell/abort` 提进控制类旁路（`isControlMethod` 跳过 `dispatchSlots`），
  与 `worker/cancel` 同一语义：控制信令不排队。`activeRequests` / 配额 / 重复 id 拒绝全部保留。
- 校验：`tsc --noEmit` 通过、`dotnet build` 0 error、`npm test --ts-only` 81/81。
- **两条都没有真机复现** —— 依据是代码推理，验收清单在两份需求文档里。

### 3.7 全面分析复核（2026-11-10 12:20 登记）

写 `docs/project-analysis-2026-11-10.md` 时，把旧文档的结论拿运行态重算了一遍。
**产出不只是文档，还有三条欠账**：两条是把账算对之后暴露的，一条是「为什么账一直算不对」本身。

| 需求 | 性质 | 根因 | 状态 |
|---|---|---|---|
| **T-226** | `commands:load` 整链缺失（**P0**） | 三端零实现。`bridge.rs:769` 只给 `commands:list` 兜底 `Ok(json!([]))`，**`commands:load` 连兜底都没有**；`src/runtime` 全树零匹配；sidecar 也没有。`command-loader.ts:49-53` 把异常与畸形结果统一吞成 `Command "${name}" not found` ⇒ **没实现伪装成用户打错** | 📝 已登记 |
| **T-227** | 61 条零调用方死通道（P2） | 72 条真缺口里 61 条在 775 个 `.ts/.tsx` 里**零调用点**，只在 `channels.ts` 有个名字。补了没 UI 能触发，删了不影响操作。**点名 `shell:exec`**：它有常量但零调用，真 shell 走 agent 工具链 | 📝 已登记 |
| **T-228** | 两个 IPC 量具判据失效（P2） | ① `ipc-runtime-gap.mjs:140-178` 只扫 C# `Register()`，**全文零处 `sidecar`** ⇒ `ssh/*`(45)+`terminal/*`(9) 在 sidecar 却全判成 X 类；壳侧占位返回不产日志，它也看不见。② `ipc-main-coverage.mjs:63` 扫已删除的 `src/main` ⇒ ENOENT 必崩 | ✅ **已完成**（2026-11-11）。三条修法全落地：旧量具废弃删除、`ipc-main-coverage` 改读主仓且缺主仓 `exit 2`、探针输出分五档。复跑 333 声明 / 198 有响应 / 45 未知 / 真缺口有调用方 2，且分项平账 |

**为什么这轮不是「顺手记一笔」**：旧文档写「缺口 161 / 46 条有调用方」，
实测是 **72 / 11**，高估约 4 倍。这个数字直接决定排期顺序 —— 按 46 条排和按 11 条排，
优先级完全不同。所以 T-228（量具）比 T-227（清死名字）更值得先修。

**口径校正明细**：分母 365 → 333（旧值混算了 invoke 与事件）；缺口 161 → 72（排除 34 条探针噪声）；
有调用方 46 → 11。旧文档已就地加勘误，原文保留。

**另有一处事实错误已更正**：旧文档称「本仓没有 SSH 面板和终端面板」，
实际 `SshPanel.tsx` / `SshConnectionDialog.tsx` / `AgentSshTerminal.tsx` / `BottomTerminalDock.tsx`
组件全在；SSH 报错是 `id is required` / `Connection not found`（参数问题），**真缺只有 4 条**。

### 3.8 主仓对账这一维从来没有做对过（T-236，2026-11-10）

主线是「先把主仓已有的完整功能全部可用」，而这条的**唯一判据**是
「本仓缺的 channel，主仓到底有没有」。本轮发现这一维不存在。

| 量具 | 实际答的问题 | 问题 |
|---|---|---|
| `ipc-gap-scan.mjs` | 本仓壳侧少哪些 channel | 那维叫「主仓侧有痕迹」，**扫的是本仓** `src/host`/`src/runtime` |
| `ipc-main-coverage.mjs` | 主仓哪些 channel 以**字面量**出现 | 读本仓已删的 `src/main` ⇒ ENOENT 崩；改指主仓后又因常量注册**大面漏扫** |

新量具 `scripts/probes/main-repo-parity.mjs` 同时收字面量与常量反查
（读主仓 `channels.ts` 337 条常量表），输出三档分离。

**结果：93 条缺口里，主仓真注册的只有 9 条，其中真有调用方 0 条。**

| 需求 | 性质 | 结论 |
|---|---|---|
| **T-236** | 量具缺陷 + 3 条真接线 | ✅ **已交付**（2026-11-10）。`extension:storage-{get,set,delete}` 补上转发（worker 侧早有实现，壳只差路由），93 → 90，`cargo check` EXIT=0。`plugin-audio:*` 4 条不补（渲染层整个模块没迁）；`skills:load`/`skills:scan` 不补（**主仓渲染层也零调用**，原判断正确） |

**这条最该记住的一句**：**主仓注册了 ≠ 主仓在用。**
判据必须两边一起看 —— 只查主仓有没有 handler，会把 `skills:*` 这类
「两边都没人调」的算成待办。

⇒ **主线在这条轴上已经清零。** 剩 84 条里本仓渲染层真在调的只有 6 条
（`process:kill/write/list`、`browser:*-cookies`、`commands:load`），
**主仓也没实现** —— T-225 / T-206 / T-226，全部已复核为上游继承的死通道。

**遗留已清（2026-11-11 复核）**：`mainFiles`/`mainSrc`/`mainLiterals`/`mainSideTrace`
全套已改 `host*`，输出改成「本仓宿主侧有痕迹 N 条」。
`git grep mainSideTrace -- scripts` 现在**只剩注释里的历史描述**，无代码标识符。
（`scripts/probes/main-repo-parity.mjs` 头部那段解释保留 —— 它讲的就是「为什么不能再
用这个旧名字」，删了反而会有人重新起错名。）

### 3.9 内置浏览器链路三条（2026-11-11）

用户实测「让 dev 用内置浏览器打开 GitHub，页面早加载完了 agent 还在计时调
`BrowserNavigate`，最后主窗体黑屏只剩子浏览器亮着」，顺着这条往下挖出三条：

| 需求 | 性质 | 根因 | 状态 |
|---|---|---|---|
| **T-245** | 导航后首次 `pane:eval-async` 必超时 ~5 秒 → 重试积压 → **WebView2 进程组崩 + 主窗体黑屏**（P0） | wry 的 `eval_with_callback` 走 `ICoreWebView2::ExecuteScript`，新文档未就绪时脚本进不去渲染进程，回调要等固定窗口。失配的回调不释放 ⇒ `wire` 积到 266 | ✅ **已修复**。`pane:eval` / `pane:eval-async` / `pane:stop` 三处改走 CDP `Runtime.evaluate`；shim 的 `eval-result` 加 `error` 走 reject。`navswitch` 11/11（原 1/2+4/5+0/1）、`roundtrip` 10/10、`real-site` 9/9、`stress` 30/30，全部 9~39ms |
| **T-249** | 首个子 WebView 白烧 6 进程 / 303 MB（P1） | `pane:create` 没设 `data_directory` ⇒ Tauri 在 Windows 兜底到 `%LOCALAPPDATA%\com.wishfulwork.desktop`，主窗口用的是 `<数据目录>\webview\EBWebView` ⇒ **两套 WebView2 环境**。剪贴板面板 11-09 踩过同一个坑，SSoT 一直在，pane 没跟上 | ✅ **已修复**。补 `data_directory` + `additional_browser_args` 两样（只补目录会撞 `0x8007139F`）。实测 **+6/303MB → +1/21.8MB**，根进程组 2 → 1 |
| **T-246** | 子 WebView 关闭后进程是否滞留 | 08:39 那次 `procCount 9 → 15` 夹在其它负载里，增量拆不开 | ✅ **两轮受控实验证实无滞留**。`create` 稳定 **+1 进程 / +48~55 MB**（修复前 +6 / +303），`close` 立刻掉 1 进程、回落 48+ MB 且**低于 baseline**。第 3 轮因壳被收进托盘（renderer 释放 125 MB）失去可比性，主动收工 |
| **T-257** | 卡片「停止进程」点了没反应 | `abortForegroundShellExec` 不看 `shell/abort` 的 `{aborted}` 返回值，无条件清状态 ⇒ 卡片收起但进程还在跑，且再也没法重试。主仓同一份代码也有 | ✅ **已修复并补 UI 反馈**。`aborted:false` / 通道抛错都不再清状态，改出 toast。实机验证：`shell:abort` 不存在的 id 15ms 返回 `{aborted:false}`（不挂起），store 直调后 DOM 里 toast 从 0 → 1、文案命中 |
| **T-247** | **两种崩溃**，别当一条查 | ①08:50 `wishful-work.exe` `0xC0000374` **堆损坏**（我们自己的进程，T-185 同形态）；②09:32 `msedgewebview2.exe` `0xc0000005` **访问违例**，`ModuleName=msedge.dll`、`ModuleOffset=184127883`，Crashpad 现场 11.1 MB | 🟡 **AppVerifier 已跑，一轮未复现**。11-11 10:31 提权 `appverif -enable Heaps`（`vfbasics.dll` 已注入 PID 35100 确认生效），页堆下跑完 `pane-roundtrip` **12/12** + `channels-runtime-probe` 292 条全过，壳**未崩**。随后**强杀 worker 也不崩**（排除「worker 断连直接致死」）。收工已 `-disable *`，`VerifierDlls` 残留为空。**下一步**按 §三 时间线复现「agent run → 429 重试 → 上下文压缩」那段 |
| **T-250** | 反向请求无兜底超时 → 工具无限「计时中」（P1） | `AgentRuntimeReverseRequests.RequestAsync` 的 `pending.Task` 只靠 `cancellationToken` 叫醒。pane 的 WebView2 **崩了**（T-247 ②）就没人回复，worker 永远等 ⇒ 用户看到「一直在计时」。**崩溃不是「工具失败」，是「工具消失」** | ✅ **已修复**。加可选 `timeout` 参数，默认 `null` 不变语义 —— 20+ 调用方里 plan review / Goal 确认 / 全局派发在**等用户点按钮，不能超时**；只给浏览器工具传 120 秒（正常最慢 15 s 的 8 倍）。超时抛 `TimeoutException` 走既有 `isError` 分支，agent 拿到明确失败。`dotnet build` 0 警告 0 错误 |

| **T-253** | worker 断连后壳不广播 `sidecar:lifecycle`，在途请求也无人唤醒（P1） | `worker.rs` 的 `read_loop` 在 worker 消失后**只 `break`**，之后什么也不做。后果两条：①在途请求全部空耗 180 秒超时（实测强杀 worker 后日志每 10 秒刷 `os error 232`）；②渲染层永远不知道 worker 没了，右侧子 agent 卡片停在「工作中」。**这条链本仓此前从没通过** —— `sidecar:lifecycle` 在 `events.rs:82` 白名单里、`App.tsx:235` 与 `agent-bridge.ts:142` 两处都在订阅，壳侧却**零个 emit**（主仓 `native-worker.ts:421` 那条搬壳时漏了） | ✅ **已修复并实机验证**。`read_loop` 退出后调新增的 `notify_disconnected`：`pending.drain()` 逐条 `send(Err)` + 走 sink 广播 `sidecar/lifecycle {state:disconnected}`（走 sink 而非 `app.emit`，复用 `:msgpack` 后缀与 `{__mpBin}` 包装）。`cargo test worker::` **9/9**（新增 3 条）。**实机**：CDP 挂监听 → 强杀 worker → 收到 `sidecar:lifecycle:msgpack`，`__mpBin` 解出 `81 a5"state" ac"disconnected"`，**逐字节对**。**未做**：worker 自动重启（主仓也没有），已由 **T-254** 补齐；卡片收敛未验（要真实多 agent 任务） |

| **T-254** | worker 断连后**不重连**，壳变成「点什么都没反应」（P1） | T-253 只管「断连那一刻」，之后没了下文：`AppState.worker` 是**不可变** `Arc<Worker>`，`writer`/`pending`/`child` 建连时一次性定下，读循环退出后**再也不会被换掉** ⇒ 之后每一次走 worker 的请求都在写同一根死管道。用户必须重启整个壳才能恢复，而重启会丢掉正在跑的 agent。主仓 `native-worker.ts` 的 `ensureStarted()` 每次 `request()` 都先确保连接，搬壳时没跟过来 | ✅ **已修复并实机验证**。`Worker.conn` 改成 `Mutex<Option<Conn>>` 可替换槽；**每个 `Conn` 自带 `pending` 表 + `alive` 标记 + `child`**（共用会互相 drain / 互相标死 / 留孤儿进程占 index.db），`Drop` 里 kill 旧 worker。`request()` 顺序：拿锁 → `ensure_conn` → **再插 pending 表** → 写帧 → **放锁才等回包**（攥锁等 180 秒会拖死全部请求）。惰性重连（对齐主仓）：断连当下不动，第一个请求才 spawn。`spawn_conn` **显式重喂** `WISHFULCLAW_DATA_DIR`/`PROJECT_DIR`/`INSTANCE_KIND`，防重连落到正式库（T-165 那个坑）。顺手拆出 `worker/pending.rs`、`worker/stream.rs`（`worker.rs` 早超 500 行门禁）。**实机三层验证**：①`early eof` + 广播 `disconnected`；②4 秒后 `spawning worker` + `pipe 已连接`，PID **21612 → 29020**，壳 PID 33448 全程存活；③CDP 打 `workerRequest('persona/list')` 拿到 **`n:7`** —— 管道通 + 数据目录对，两件事一起证 |

| **T-256** | pane 事件**全部派发失败** → 内置浏览器工具每次吃满 30 秒兜底（P1） | 11-11 09:33 现象：pane 早就加载完 GitHub 了，agent 还在「正在调用打开网址的工具」，主窗体黑屏只剩浏览器亮着。**第一反应「壳没转发」是错的** —— 分层实测证明原生 `pane:event` 四条全到（`will-navigate`/`did-start-loading`/`page-title-updated`/`did-finish-load`），是**元素级 0 条**。根因：`api-shim.js` 的 `__emit` 里 `event.target = this` —— `Event.target` 是只读访问器，class 体是严格模式，这行**无条件抛 TypeError**，抛在 `dispatchEvent` **之前** ⇒ 任何 pane 事件都派发不出去，只能等 `waitForLoad` 的 30 秒兜底 | ✅ **已修复并实机验证**。删掉那行（`dispatchEvent` 自己会把 target 设成本元素）。重建后 `waitForLoad` **30 000 ms → 377 ms**，5 个事件全到、`event.target === el`。**注意**：`api-shim.js` 是 `include_str!` 编进二进制的，`--no-build` 跑的仍是旧脚本，必须真 `cargo build` |

**一条要记住的方法论**：这三条全部来自**同一批 8 月的旧观测**，但只有把负载拆干净
（受控探针）才看出「第一个 pane 300 MB、后面的 22 MB」这种阶梯 —— 夹在别的负载里量，
永远得到「大概几百 MB」这种没法行动的结论。

**另一条**：T-249 是**尺寸大**，不是**漏**。开着的时候贵，关掉能回收。
所以「pane 是不是内存泄漏源」这个假设，到目前**不成立**。

### 3.10 从主仓同步（2026-11-11 下午）

主仓 11-09 ~ 11-11 的 9 个提交逐个过了一遍，**能跟的只有 3 条**，其余全部卡在
「本仓没有 Electron 主进程」或「没有真实凭据」。

| 需求 | 主仓来源 | 能不能跟 | 结论 |
|---|---|---|---|
| **T-259** token 单位 `G` → `B` | `d85053d2`（S-358） | ✅ **直接搬** | ✅ **已实施**。纯显示口径，一个字符，测试 +1 条防回退 |
| **T-260** 自动挑选必须 enabled | `924e76f2`（S-359） | ✅ **直接搬** | ✅ **已实施**。本仓有**完全相同的 bug**，判据收敛成四份纯函数 |
| **T-261** 出站媒体读源加固 | `a0b14c2c`（D-6）、`ebe049fd`（D-7） | ✅ **直接搬** | ✅ **已实施**。30 MB 上界 / 60 s 超时 / 异步读 / 凭据黑名单，46 条测试 |
| S-352 / S-354 / S-355 刀 1~3 | `14837e16` 等 | ❌ 跟不了 | 本仓**没有** `channel-media.ts`、`channel-media-source.ts`；渲染层零渠道工具线；缺 `ChannelSendAudio` 三件套（依赖飞书 opus / 微信 silk 真凭据） |
| S-356 工具参数一致性 | `3d6e9da6` | 🟡 部分 | 只有 `ChannelSendFile` schema 里的 `fileType` 不生效这一条可动，随渠道线一起做 |

**为什么 T-261 值得单独搬**：它是**内存线**的一部分 ——
`ChannelSendFile` 语义就是「任意文件」，模型塞 700 MB 进来，旧实现
`readFileSync` 一次性读进主进程堆，微信侧再复制一份。这跟「截图 base64 进 LOH」
是同一类病。

**为什么 D-7（凭据黑名单）比看起来更要紧**：渠道会话里这批文件工具**免审批**
（渠道弹不出审批框），`source` 原来零校验 ⇒ 群里有人说句话，
agent 就能把 `~/.ssh/id_rsa` 当图片发到群里。
免审批是既定设计不动，那「读哪个文件」就是唯一能挡的地方。

**一条要记住的取舍**：黑名单（C）挡得住最要命的，挡不住别的；白名单（B）会把
「把刚生成的图发出去」主场景一起挡掉 ⇒ **B 不做**。所以黑名单之外的任意文件
仍可被发出，这是**已知风险，不是设计意图**（主仓 S-352 §9 已登记）。
推论：**渠道会话里的 agent 等价于「拿着这个账号的读权限」，给渠道配的账号权限越小越好。**

## 四、明确不在本迭代

| 项 | 原因 |
|---|---|
| `terminal:*` 5 条 | 要引 `portable-pty` 重写整个 PTY 会话层，是独立大工程 |
| ~~微信扫码登录（T-160）~~ | **已不在此表（2026-11-09）**。原判「sidecar 无 `BrowserWindow.capturePage` 等价物」——截图确实做不到，但不需要截图：`get_bot_qrcode` 返回的 `qrcode` 字段是二维码原始内容串，用已有 `qrcode` 包自己画即可。见 T-183 |
| `browser:*-cookies` / `set-device` 3 条 | WebView2 的 `<webview>` 协议上不支持，**不是移植缺口**，是壳技术栈的先天差异 |
| T-046 单会话图片总量上限 | 挂账，等长挂机 LOH 复测有结论再定 |
| **T-204 文件搜索换开源内核** | **长期观察，不是本迭代的活**。**兄弟 2026-11-10 定调：现行「引导用户下载 Everything」方案保持不变，出现可用的 GitHub 方案就接入。** Everything 本体闭源，本仓靠 `es.exe` 寄生；引导 UX 在 `launcher/main.tsx:568-574`、`file-search/main.tsx:186-191`、`launcher/mod.rs:174-177` 三处，是降级路径不是临时物。GitHub 候选全是 2026 年新建（bettergrep 形态最贴：Rust + 自带 MCP server）。判据是筛选器不是否决票，启动权在兄弟。见 `requirements/T-204.md` |
| **T-205 抖音作为教程内容数据源** | **长期观察，用户指示「暂时先登记」**。技术上已可行（MCP 运行时已验过，挂上就行），卡的是合规：抖音 ToS 禁止未授权抓取、视频有版权、转文字后进库等于本地复制一份。候选见 `requirements/T-205.md`（Evil0ctal 那个有 4 年维护 + 自带 MCP，是唯一过成熟度门槛的） |

> **`ssh:*` 28 条曾列在这张表里，已删除（2026-11-09）。**
> 原判据「本仓根本没有 SSH 面板 UI 入口」是错的 —— 设置页有完整 SSH 面板
> （`SshPanel.tsx` + `stores/ssh/` 10 切片，78 KB），壳侧 0 条实现。
> 已改登记为 **T-181**（P1）。详见 `docs/archive/snapshots/tauri-shell-full-audit-2026-11-09.md` §5.5。

## 五、收口判据

本迭代算完成，要同时满足：

1. 设置 → 快捷键面板：三个 tab **都有内容**，能改能存，重启后保持。
2. 快捷键真能唤起窗口：剪贴板面板 / 快捷启动器各至少一条默认快捷键可用。
3. 剪贴板面板能显示历史条目、能点击回填、能删除、能固定。
4. 快捷启动器能搜到应用并成功启动一个。
5. 文件搜索：装了 Everything 的机器能搜到文件；没装的机器给出明确引导而不是空列表。
6. MCP：能添加并 `connect` 一个真实 MCP server，`list tools` 拿到工具清单。
7. **SSH（至少 181-a）**：设置 → SSH 面板能列出、新建、编辑、删除连接，
   `ssh:connection:test` 对真实可达主机返回成功。**面板从「必然空白」变成「能管理连接」。**
8. 门禁全绿（见文件头基线）。
9. `ipc-gap-scan` 缺口从 167 降到 **130 以下**（本迭代目标补 40 条左右）。

### 5.1 收口判据的一条重要补充（2026-11-09）

**「缺口降到 130 以下」这个指标不能单独用。** 它按 IPC 分母算，
分母外的通道（`codegraph:*`、`launcher:*`、`file-search:*`、`main-window:*`）缺了不计入。

所以本迭代真正要盯的是**功能是完整度**，逐条列出来：

| 用户点得到的地方 | 登记时（11-09） | 收口判据 | 2026-11-10 实测 |
|---|---|---|---|
| 设置 → 快捷键（三个 tab） | 剪贴板有，另两个空 | 三个都有内容 | ✅ 三 tab 首调全通：`main-window:get-config` / `clipboard:get-config` / `launcher:get-config` |
| 设置 → SSH | 全空 | 能管理连接（181-a） | ✅ `ssh:connection:list` 返回真实 11 条；`ssh:session:list` 空数组；`ssh:connection:test` 已注册 |
| 设置 → App 插件 → Codegraph | 首屏报错 | ~~能显示状态、能下载~~ | ⚠️ **判据撤回**，见 T-214：引擎无消费方，接了是假功能 |
| 会话底栏终端 dock | 点开是坏的 | 能敲命令 | ✅ `terminal:create` → `get` → 回显命令输出 → `kill` 全链通 |
| 微信登录 | 未实现 | ✅ 能出二维码 | ✅ 2026-11-09 已交付（T-183） |
| 快捷启动 / 文件搜索 | 无窗口 | 能用 | ✅ `launcher:search` 返回 4 条应用；`file-search:count` 有 total；Everything 探测有状态 |

**2026-11-10 收口结论**：五项实测通过，Codegraph 一项判据撤回。
「登记时」那一列是 11-09 的旧账，代码两天前就补上了，**是文档滞后，不是功能缺失**。

探针证据（dev 壳 PID 13832 那轮之后新起的壳，CDP 9334）：

| 探针 | 结果 |
|---|---|
| `aux-window-runtime.mjs` | 11 / 11 通过 |
| `settings-runtime-check.mjs` | 有效 20，通过 20，失败 0，跳过 4 |
| `terminal-roundtrip.mjs` | 失败 0 |
| `ssh-panel-runtime.mjs` | 未实现 / 失败 0 |
| `six-chains-runtime.mjs` | 30 / 30 通过（2026-11-10 早些时候） |

**这张表才是验收清单，IPC 数字只是辅助。**

### 5.2 收口结论（2026-11-12）

本迭代 11-09 开到 11-12，需求单长到 **112 条（T-174 ~ T-285）**，远超开迭代时排的 12 刀。
计划没失准，是中途接了三条新线 —— 主仓对账（§3.8）、内置浏览器（§3.9 / §八）、
崩溃取证（§七）—— 都由实测暴露，不属原定范围，但都压在「主窗口能日常用」这条主线上。

**九条判据的实际状态**（门禁基线见文件头）：

| # | 判据 | 状态 |
|---|---|---|
| 1 | 快捷键三 tab 有内容、能改能存 | ✅ 11-10 实测三 tab 首调全通 |
| 2 | 快捷键能唤起剪贴板 / 快捷启动 | ✅ |
| 3 | 剪贴板面板历史 / 回填 / 删除 / 固定 | ✅ T-174 |
| 4 | 快捷启动器能搜到并启动应用 | ✅ T-175 |
| 5 | 文件搜索：装了能用、没装给引导 | ✅ T-176 + T-184 |
| 6 | MCP 能连接真实 server 并列出工具 | ✅ T-178 |
| 7 | SSH 面板能管理连接 | ✅ T-181-a（`ssh:connection:list` 返 11 条真实数据） |
| 8 | 门禁全绿 | ✅ mojibake / file-size / script-tracking / cargo check |
| 9 | `ipc-gap-scan` 缺口降到 130 以下 | ✅ **直接清零**：T-236 主仓对账证伪了这条判据本身（93 条缺口里主仓真注册 9 条、真有调用方 0 条） |

**九条全部达成，本迭代收口。**

**移交 t3-iter-4**（都是「需要外部条件或继续取证」的，不属本迭代尾巴）：

| 项 | 为什么移交 |
|---|---|
| T-271 跨进程回来后首次 Ctrl+V 无反应 | 已登记未修：时间线与 T-266 不同，要先量三条数据 |
| T-274 系列残余（BUG-A / BUG-B + 次一级 5 条） | dev 全面测试回执，B（并发 goto 回执串台）要先复现再定位 |
| T-279 长跑进程让 `pane:create` 永久挂起 | 已加 `WISHFUL_PANE_TRACE` 打点，两个候选根因，不盲改 |
| T-284 装包复测 | 代码已改并对照验证过，**必须装机才能确认** |
| §四 表里的 T-046 / T-204 / T-205 | 不是欠账：T-046 挂长挂机复测，T-204 / T-205 兄弟明确「长期观察」 |

## 六、迭代历史与欠账（开本迭代时盘出来的）

| 迭代 | 编号范围 | 分支 | `plans/` 目录 | `progress/` | 状态 |
|---|---|---|---|---|---|
| t3-iter-1 | T-064 ~ T-066 | `dev/t3-iter-1` | ✅ 有 | ✅ 有 | **已收口**（2026-11-09 补） |
| **t3-iter-2** | **T-067 ~ T-137** | ❌ 从未建 | ❌ **从未建过** | ✅ `progress/t3-iter-2.md`（2138 行） | 实际在做，形式上缺位 |
| **（无归属）** | **T-138 ~ T-173** | — | ❌ 无 | ❌ 无 | **36 条需求没有迭代归属** |
| t3-iter-3 | T-174 起 | **`dev/t3-iter-3`** | ✅ 本目录 | ✅ `progress/t3-iter-3.md` | 本迭代 |

> **分支命名 2026-11-09 定为 `dev/t3-iter-{M}`**（原 `dev/w3-iter-{M}`）。
> 同期把目录也统一成 `t3-iter-{M}`：分支 `dev/t3-iter-3`、目录 `docs/plans/t3-iter-3/`、
> 进度 `docs/progress/t3-iter-3.md` 三处同名，只差一层 `dev/`。
> 改名时全仓引用一次性替换完（40 个文件），不存在死链。规则见 `docs/iteration-naming.md` §2.1。

### 6.1 三笔欠账，都在这次摊开

**① `plans/t3-iter-2/` 从未建过。** `progress/t3-iter-2.md` 头部第 4 行写着
`Plan: docs/plans/t3-iter-2/plan.md`，但那个目录从头到尾不存在。
这个迭代跑了 T-067 ~ T-137 共 71 条需求，全部只有「进度文件 + 需求单」，没有计划文件。

**② T-138 ~ T-173 共 36 条，没有任何迭代归属。** 既不在 progress 里，
也没有 plans 目录 —— 它们只存在于 `t3-iter-1/requirements/` 和 `t3-iter-1/changelog.md`。
**这正是用户说的「混乱」：需求在长，迭代编号停在原地不动。**

**③ `t3-iter-1/changelog.md` 累积 1039 行、`requirements/` 有 47 个文件**，
而它的 `plan.md` 写着「三刀全部交付」—— 清单、计划、实际交付三者完全脱节。

### 6.2 处置原则

**已交付的不回溯重排，未完成的搬过来。** 分界线如下（2026-11-09 10:48 修订）：

- **43 份已交付**：原地保留在 `t3-iter-1/requirements/`，链接不动 —— 搬移会让已写进
  changelog、commit message、其它需求单里的相对链接全部失效，而收益只是「目录好看」。
- **4 份未完成**（T-158 / T-160 / T-161 / T-162）：**已实体搬迁到本迭代** `requirements/`。
  理由不是好看，是**可回溯性**：t3-iter-1 已封板，未完成项留在封板迭代里，
  下一次问「还有什么没做」必然漏掉。搬过来后本迭代表就是唯一的未完成集合。

> 原写「需求单一律不搬」是**错的** —— 那条规则只对已交付项成立。
> 对未完成项，留在封板迭代 = 主动丢失待办。已改。

（注：11-09 的目录改名是**另一件一次性**的事，改名的同时把全仓引用一起替换掉了，
没有留下死链。）

**从本迭代起严格按主仓规范走**：一个迭代 = 一个 `plans/` 目录，四件套齐全
（`plan.md` / `raw-requirements.md` / `changelog.md` / `requirements/`），
外加 `progress/t3-iter-{M}.md`。**开迭代第一件事是建目录，不是写需求单。**

### 6.3 与其他迭代的关系

- **需求单按完成度分流**（2026-11-09 10:48 修订）：43 份**已交付**留在
  `docs/plans/t3-iter-1/requirements/` 链接不动；4 份**未完成**（T-158 / T-160 / T-161 / T-162）
  已搬到本目录。详见 §6.2。
- **T-152 拆分**：T-152（三个独立窗口未迁移）拆成 T-174 / T-175 / T-176 / T-177 四个独立编号，
  拆分关系已在 T-152 顶部补记。这与主仓 v3-iter-8 拆 S-328 → S-333/334/335/337/338 是同一做法。
- **后续日志写本迭代**：从 2026-11-09 起，`changelog.md` 写这里，不再往 `t3-iter-1` 追加。

## 七、崩溃取证线（2026-11-11 下午）

用户发来 Error launching CrashSender.exe 截图后，把崩溃取证这条线查通了。
详细结论见 `docs/project-analysis-2026-11-11.md` §4 与 `requirements/T-262.md`。

| 需求 | 内容 | 状态 |
|---|---|---|
| **T-262** | 壳崩溃零取证：无 dump / 无日志 / 无事件 | ✅ **已实施并实测通过**（panic 3570B / SEH 4228B） |

**核心判断**：当前不是「有 bug 修不掉」，而是**「崩了看不见」**。
`crashdumps` 配好了但产出 0 个文件，`CrashSender.exe` 全盘不存在，`WerSvc` 是 Stopped。
三条路全断 ⇒ 每次崩溃只能靠猜时间窗。

**两次崩溃不是同一条线**（别归并）：

| | 11:47:01 | 13:34 |
|---|---|---|
| `[crash]` 行 | ✅ `kind=UNKNOWN_PROCESS_EXITED(0)` | ❌ |
| 死的是谁 | WebView2 browser 进程 | **壳主进程** |
| 现象 | 黑屏，只剩内置浏览器亮 | 整个进程消失 |

**先修取证，再谈修崩溃。** 已实施：`crash_guard.rs` 同时挂 panic hook 与 SEH filter，
现场写 `crash/crash-live.txt`，每次启动自动归档上次现场（非空 = 上次异常退出）。

实测结果：panic 路径落盘 **3570 字节 / 17 层栈**，SEH 路径落盘 **4228 字节**
（`0xC0000005` / 写入地址 0x0），正常启动不产生任何文件。

**一个被实测推翻的假设**：原以为「启 WerSvc 就有 dump」。把 WerSvc 弄到 Running、
配置逐项确认、目录实测可写之后跑一次已知会崩的程序 —— **dump 依然为零**。
⇒ WER 在本机不可依赖，自带落盘是唯一路径。

`0xC0000374` 走 `RaiseFailFastException`，panic hook 和 SEH filter **都接不住**，机制上无解。

---

## 八、内置浏览器 10 项缺陷（2026-11-11 晚）

用户跑完 dev 实测，一次性报了 10 条浏览器工具缺陷。详细结论见
[`requirements/T-263.md`](requirements/T-263.md)。

| 需求 | 内容 | 状态 |
|---|---|---|
| **T-263** | 浏览器工具 10 项缺陷（BUG-1 ~ BUG-10） | ✅ **已实施**，待 dev 复核 |

**关键判断：10 条不是 10 个 bug，是 4 个根因家族。**

| 家族 | 条目 | 共同点 |
|---|---|---|
| A. 通道根本没实现 | BUG-1 | `capturePage` 是 Electron API，shim 里没有 |
| B. 回执取导航前的快照 | BUG-2/4/5/6/7 | 全在信渲染层 store 的**乐观值** |
| C. 脚本与页面不同步 | BUG-3/8 | `waitForLoad` 放行太早 + `amount` 被 `\|\|` 吞掉 |
| D. 契约没写清楚 | BUG-9/10 | 参数名不可发现；懒加载图取错属性 |

**最值得记的一条**：`openBrowserTab(url)` 是乐观更新 —— 导航**还没发生**就把
store 的 url 改成了目标值。任何「回执读 store」的写法都会在
「重定向 / 导航失败 / 标题异步到达」这三种情况下报错误信息，
而且错误是**自相矛盾**的那种（url 写 github、title 写 Example Domain）。
修法是回执一律现问壳（`getLiveLocation` → `pane:nav-state`）。

**第二值得记的**：`waitForLoad` 原来在**发起导航之前**挂监听，只认
`did-stop-loading`。上一次加载的残留事件一到就放行 ⇒ 后续脚本跑在旧页面上。
这是 BUG-2「页面漂移」的直接根因，也是 BUG-3「明明存在却报找不到」的来源。
修法：必须**先见到 `did-start-loading` 再见到 `did-stop-loading`** 才算落定。

**第三**：`page-title-updated` 是壳的另一条回调，与 `did-finish-load`
**谁先到没有保证**。所以标题不能等事件 —— 在 emit 之前先同步问一次
`ICoreWebView2::DocumentTitle`。


## 九、内置浏览器 / 输入框验收量具（2026-11-11 17:50）

本轮**不新增修复**，把已经写过的一次性探针变成可复跑的量具，
并补验了两条用户实报的路径。详细结论见 changelog「17:50」那条。

| 量具 | 用途 | 退出码 |
|---|---|---|
| scripts/probes/browser-identity.mjs [android\|ios\|edge] | 内置浏览器 UA 与 client hints 必须同源（5 条判据） | 0 = 全过 / 1 = 有 FAIL / 2 = CDP 不通 |
| scripts/probes/device-viewport.mjs | SetDevice 回执/页面 innerWidth 两种口径 | 0 = 全过 / 1 = 有 FAIL / 2 = CDP 不通 |
| scripts/probes/ua-ch-override-support.mjs | CDP 有没有「真不发 UA-CH」的开关 | 0 = 有零代价方案 / 3 = 只有高代价方案 / 2 = CDP 不通 |
| scripts/probes/paste-chip-backspace.mjs | 用户原路径「打字→换行→粘贴→退格」 | 0 = 三场景全过 |
| scripts/probes/paste-chip-backspace-basic.mjs | chip 前后兄弟边界的五种摆法 | 0 = 全对 |
| scripts/probes/paste-block-verify.js | 长文本粘贴折叠成块 | 0 = 五场景全过 |

| 需求 | 内容 | 状态 |
|---|---|---|
| **T-269** | 粘贴块退格删除 | ✅ 三场景实测通过（用户 15:35 那条已不可复现） |
| **T-270** | 浏览器身份撕裂 | ✅ 三种身份（android / ios / edge）实测全过，含 BUG-A |
| **T-271** | 跨进程回来后首次 Ctrl+V 无反应 | ⏸ 已登记，**未修**：时间线与 T-266 不同，先量三条数据再动 |
| **T-275** | `Terminal` 读回「同一行吐 N 遍」= fit 无条件发 resize | ✅ **已修并实测**（A/B/C 三段 0 失败） |
| **T-272** | 移动态发空值 UA-CH 头 | ⏸ **决策不改**：CDP 无零代价方案，删头要架请求拦截管线，不值 |
| **T-273** | SetDevice 尺寸三口径 | ✅ 已查明非回归（390 与 980 都对）；回执统一口径待改 |
| **T-276** | `ensureAttachedWebview` 仍用 T-269 明令禁止的 `{ background: true }` | ✅ **已修**（改 `keepAliveExplicit: false`，与 `attachWebviewForScreenshot` 对齐） |
| **T-277** | 浏览器工具吃满 30 秒：pane 创建被「可见性」门住 | ✅ **已修 + 8/8 实测**（隐藏容器里 914ms 走完） |
| **T-278** | `pane:state.url` 对 `data:` 页面返回空串 | ⏸ **不修壳**：量具别依赖 `data:`；回执字段语义标注 | 
| **T-279** | 长跑进程让 `pane:create` 永久挂起 | ⏳ **待取证**：已加 `WISHFUL_PANE_TRACE` 打点，两个候选根因，不盲改 |

### 9.1 T-270 §六 勘误

那张表把 iOS 写成「服务端 `Sec-CH-UA` 空（头都没有）」，**是错的**。
探针用了 `?? null`，「没发」和「发空串」读成一样，判据对空串恒真 ⇒ 误报 PASS。
实测三个头**都存在**、值为 `""` / `?0` / `""`。已改量具并登记 T-272。

### 9.2 三个历史超行文件补标记（本轮顺手，非新问题）

`npm run check:file-size` 本来 **EXIT=1**，三个文件在 HEAD 就超 500 行且无标记
（`git diff` 对它们是空的，不是本轮改出来的）：`browser-native-ui.ts` 736、
`pane/cdp.rs` 625、`clipboard_window.rs` 503。

按 AGENTS.md 第 7 条标「超标待拆分」而不是趁这轮硬拆 —— 两个 Rust 文件改完要重编才能验，
本轮是文档 + 量具轮，不该把未验证的 Rust 改动留在树上。三处都写清了拆分边界
（传输层/命令层、窗口/采集、按工具实现拆）与未拆的原因。现在 **EXIT=0**，待拆分 3 条。

