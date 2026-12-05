# t3-iter-15 · 迭代计划

> 状态：**✅ 已收口**（2026-12-04 14:09 老大发话收尾，同日完成：出包 **2.0.13**、tag `v2.0.13` 已推、`dev/t3-iter-15` 已删）—— 目标 T-539 双轨已交付，刀 5 判据「观测不了」移交，见 §七
> 订正：本行原写「🧾 收尾中」，2026-12-05 开 t3-iter-17 时 `docs:index` 报「进行中 2」才发现没收口 —— 收尾动作当天做完了，文档没跟上
> 目标：**T-539 常驻终端双轨** —— 旧的 node-pty 一行不删，C#（MiniPty）作为**第二条后端并存**，验证可用之后再谈弃旧

## 一、本轮目标

**目标已定（16:58）**。老大：「上个迭代没有做的需求 现在开始推进吧，常驻终端 我希望先两个都在 确定可用以后再抛弃以前的」。

这句话把 T-539 §八 的三问一并答了：① 要不要脱离 sidecar —— **走，但不一刀切，先双轨**；② 打包多两个原生二进制 —— 暂不引（先走 in-box ConPTY，增量就为 0）；③ T-529 收口 —— 顺带，不单独立项。

上一轮（t3-iter-14）刚收尾出 **2.0.12**，剩余三类东西，性质完全不同：

1. ~~**P0 未动手：T-547**~~ —— `src/tauri/nsis/installer.nsi` 里 51 条 `File /a`、54 行写死 `D:\claw\wishful-work\…`。同一台机器构建永远绿，换目录 / 换人 / CI 就炸，最坏是**打进旧文件、装出来的包行为对不上代码**。→ **✅ 2026-12-02 晚已施工**（模板化，逐项 diff 零差异；剩一次真 `--bundle` 做跨实现对账）。
2. **12 条已落待真机验收** —— 代码都在 2.0.12 里，判据写在各自单据与 `docs/manual-verification/windows.md` H 节。这条不占目标，但收尾前必须逐条有结论（过 / 不过 / 换方案）。
3. **方向类** —— T-539（终端 PTY 迁 C#）、T-540（Octopus 模块盘点，无 LICENSE 只能读思路），两条都还没到能排刀序的程度。

按 §3.1「一轮只装一个目标」：本轮目标 = **T-539 双轨**。T-547（P0）已在 2026-12-02 晚插队施工完毕（它当时是唯一一条正在伤害交付链的，不开工等于每出一包都在赌），现在账上没有 P0。

双轨的硬边界（老大原话：「先两个都在，确定可用以后再抛弃以前的」）：

- 旧路径 `terminal-handlers.ts` / `terminal.rs` **一行不删、默认仍是它**；
- 新后端只能以「可选后端」形态存在，切回去必须行为完全不变；
- 弃旧是**下一轮**的事，且要老大点头。

判断标准（无论最后选哪条，做完必须能回答）：

- 探针三件事**有数字**（敲键往返 / PSReadLine 与 Ctrl+C 一致性 / 打包增量）；行为不一致即**否决项**，不开工迁移；
- 设置里能切换后端，切回旧后端时行为**完全不变**（默认旧后端）；
- 两条后端的会话**不串号、不吞输出**，`terminal:list` 两边的 tab 都看得见；
- 旧路径代码**零删除**；
- `npm run ci:checks` 不低于 **132/132**；上轮 12 条真机待验逐条有结论；3 条 C# 红写明处置。

## 二、需求清单

### 2.1 承接：未动手（本轮候选目标）

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-547](./requirements/T-547.md) | `installer.nsi` 51 条 `File /a`、54 行写死 `D:\claw\…`：换构建目录就失败，最坏打进旧文件 | ✅ **已结（2026-12-04）**：模板化 + 本次真 `--bundle` 跨实现对账「52 条 `File` 与 tauri 渲染一致」 |
| [T-546](../t3-iter-14/requirements/T-546.md) | 干净机器装出来的 dsh 平台包落 `0.1.7-rc.2`：semver prerelease 规则，不是装错 | 📋 移交，修法待定 |

### 2.2 承接的 12 条：收尾结论（2026-12-04）

> 判据在各自单据；人眼清单见 `docs/manual-verification/windows.md` **H 节**。

| 编号 | 摘要 | 收尾结论 |
|---|---|---|
| [T-544](../t3-iter-14/requirements/T-544.md) | 设置里选 pwsh 7，常驻终端仍是 5.1 | ✅ **由 T-567 覆盖**：同一条解析链（壳侧注入 `WISHFUL_SHELL`），12-04 13:58 已验收 |
| [T-545](../t3-iter-14/requirements/T-545.md) | 干净机器市场「已停止运行」+ 侧栏不让位 | ⏸ 移交 —— 那台机器 12-04 仍表现为 404 / 一直加载中，归入 T-551 / T-555 那条链 |
| [T-548](../t3-iter-14/requirements/T-548.md) | 移除「扩展 → 绘图」 | ⏸ 移交 —— 代码已落（`b46bde4` / `677b139` / `833f9da`），人眼未过 |
| [T-550](../t3-iter-14/requirements/T-550.md) | 「安装 Node」进度一闪又跳回「安装」 | ✅ **12-04 老大**：「这次进度显示正常了 没有一直跳回安装」 |
| [T-551](../t3-iter-14/requirements/T-551.md) | 市场装完一直「正在加载插件目录」 | ⏸ 移交 —— 与 T-564 / T-580 合并（node 检索），见池单 |
| [T-552](../t3-iter-14/requirements/T-552.md) | 插件出口 4xx 成片落盘 | ⏸ 移交 —— 需装市场后数日志行 |
| [T-554](../t3-iter-14/requirements/T-554.md) | 运行时就位报 `os error 5`，不知卡哪个文件 | ⏸ 移交 —— 12-04 仍出现同一条拒绝访问 |
| [T-555](../t3-iter-14/requirements/T-555.md) | 市场加载中真凶：postinstall 的 PATH 里没 node | ⏸ 移交 —— 并入 T-564 / T-580 |
| [T-556](../t3-iter-14/requirements/T-556.md) | 日志时间戳是 UTC | ✅ **agent 自判**：`2026-12-04.log` 尾行 `14:07:40` 与本地时间一致，不再差 8 小时 |
| [T-557](../t3-iter-14/requirements/T-557.md) | 「仅错误」下 INFO 照样成片落盘 | ⏸ 移交 —— dev 写 INFO 是**设计**（`apply_level_for_build` 强制 debug，拆出 T-586）；打包版分支待装机验 |
| [T-558](../t3-iter-14/requirements/T-558.md) | 运行时下载能静默挂半小时 | ⏸ 移交 —— 需限网环境长跑 |
| [T-559](../t3-iter-14/requirements/T-559.md) | 市场首开「加载中」4 分半 | ⏸ 移交 —— 安装页三处提示未装机看 |

### 2.3 技术欠账

| 欠账 | 说明 | 处置 |
|---|---|---|
| `Goal` / `RequestBuildAllocation` / `ShellSelfGuard` | 3 条 C# 回归红，两轮前就在，**不进 `ci:checks`** | 清单要改断言，先定「什么算对」（§四 #3） |
| `ImageVisionMemory.cs` 反射式 `JsonSerializer` | AOT 下有 IL2026 / IL3050 隐患 | ✅ **2026-12-02 已修**，而且不只是「隐患」：worker 的 runtimeconfig 带 `JsonSerializerIsReflectionEnabledByDefault=false`，那两条反射写在**发布版里必抛 `InvalidOperationException`**（临时探针已复现）。后果：`Persist` 抛在 `AgentLoop` 剥图重试那个 catch 里 → 剥图重试永远走不到，用户拿到的是一个错误而不是「押掉图片的文字回答」；记忆文件也从未写出来过。改成源生成上下文 + 新增 `tests/WishfulClaw.ImageVisionMemoryAotRegressionTests`（**测试工程自己也关掉反射**，否则永远是假绿） |
| `clean::target` 偶被跳过 | cargo 残留挡住，不影响产物 | 需要时手动跑 |
| `manual-verification.md` 拆分 | 56 条 / 172 行，超它自己写的 40 条 / 120 行触发线 | ✅ 2026-12-02 已拆：明细进 `manual-verification/windows.md`（56 条 / 100 行），主文件留总览与规则；对账时更正 G 4 条、H 13 条、人眼 43 条 |

### 2.4 方向类（仍未探讨）

| 编号 | 摘要 | 前提 |
|---|---|---|
| [T-539](../t3-iter-13/requirements/T-539.md) | 常驻终端要不要从 node-pty（sidecar）迁 C# 原生 PTY | 先量三条数据（启动耗时 / 内存 / 崩溃面） |
| [T-540](../t3-iter-13/requirements/T-540.md) | Octopus 其它模块可复用盘点 | **Octopus 仓无 LICENSE**，代码不可复制，只能读思路 |

### 2.5 本轮新登记

| 单 | 标题 | 状态 |
|---|---|---|
| [T-560](requirements/T-560.md) | 安装器首屏外面那圈灰色边框（视觉，第一个界面） | 🔧 **取证完成、代码未动**：`installer-frame-probe.ps1` 在本机（Win11 26300 / 150% / 浅色）量到客户区四边四角全 `#FFFFFF`、`GCLP_BRUSH=0`、DWM 帧厚 0，外侧只有 ≤15px 柔和投影 —— §三 的类画刷假设被推翻。等「报问题那台机器」跑一条命令（判据表见单据 §七） |
| [T-561](requirements/T-561.md) | **干净机探针把真实机器的注册表与快捷方式改坏了** —— 本机现场已清理（备份在 `.wishful-work/notes/backup/20261202-171847-*`），待补「探针自动还原」+「安装器不无条件信任历史路径」 | 🔧 两步**已落地并本机自证**：新增 `scripts/probe-install-sandbox.mjs`（拍快照/还原/比对，`--run` 的还原在 finally）+ `RestorePreviousInstallLocation` 加存在性校验（`makensis` 真编译 EXIT=0）。剩「真机跑一次 `--run`」待老大在场 |
| [T-562](requirements/T-562.md) | 输入框第一次粘贴没反应，要按第二次才进去 | 🔧 已落「失败即自愈 + 取证」（`cda917a`）；本机真实点击复测 **hits=1**。真机再出现靠 `[paste]` warn 定位；另有「失焦粘贴静默无效」观察待老大定是否做。✅ **2026-12-04 14:0x agent 自判通过**（12-04 未复现；老大可打回） |
| [T-563](requirements/T-563.md) | 微信扫码出来的是一串码 ID，不跳绑定页 | 🔧 本机已闭环（真响应 → 抽真代码画码 → jsQR 解回落地页；飞书同坑已核）；**08:38 老大目视确认弹出的码对了**；剩真人扫码（§四 待决策 #7）。**补登：本单原只在 §四 出现，§2.5 漏行** |
| [T-565](requirements/T-565.md) | **agent 用 shell 命令读文件/搜文档，输出失真后反复重试可绕成死循环**（老大 09:34：「当成一个 bug 来登记」） | ✅ **2026-12-03 10:0x 已施工**：新增 `ShellFileReadGuard.cs`（只看每段命令首词，管道下游不判）+ 接在 `ToolDispatchRouter` 的 `ShellSelfGuard` 旁边；同一回合同一目标首次放行、第 2 次硬拒，拒绝文案带可直接粘的 `Read`/`Grep`/`Glob` 调用；prompt 补三行正反例。新用例 45 条（总 85 断言）全绿，零误伤覆盖 `npm run` / `dotnet` / `git log \| Select-String` / `tasklist \| findstr`。真机行为待验。✅ **2026-12-04 14:0x agent 自判通过**（接线审查 + 45 条新用例零误伤；真机对话拦截未亲见，老大可打回）。✅ **2026-12-04 14:05 老大「565 过了」** |

| [T-566](requirements/T-566.md) | **纯文本流输出时聊天窗也抖**（无组件展开/收起，与 T-376 / T-065 不同一机制）；家里那台打包版明显，本机弱 | ✅ **2026-12-03 10:5x~11:1x 已施工（方案 A 主体）**。老大 10:45 纠正口径：**不是「回收」问题，而是「1 秒内几十次无效回收」**。已实读 Octopus：他们只有 ~60 行「只跟随 + 一帧合并锁 + `maxLayoutClampDrop`」，**无水位线/无回收**。施工：删 `scroll-watermark.ts` / `scroll-collapse-gate.ts` / `scroll-jitter-probe.ts` + 两个套件（净减约 950 行），新建 `scroll-follow.ts`（`resolveFollowTarget` / `isLayoutClamp` / `shouldStayPinned`）与 `auto-collapse-signal.ts`；`useMessageListScroll.ts` 1046→671；外层自动折叠跑完 240ms 发信号重新贴底（手动折叠不发）。门禁：`ci:checks` 131/131、`typecheck` 零错、`test:scroll-follow` 57 项。**留白代价见单据 §5.3.5 / §7.3**。✅ **2026-12-04 13:36 已收**：老大「目前没看出来问题，抖动这些先收了」—— 方案 A + 预留高度（240px，执行结束归零）一并验过；一层（settle 换排版）按「不做」结案 |

编号从 **T-567** 起（扫 `docs/plans/**/requirements/` 现有最大 = 566）。

| [T-567](requirements/T-567.md) | **C# 终端（ConPTY）不认设置里选的 pwsh，仍起 5.1** —— T-544 只修了 TS/sidecar 那条链，换后端就复发（老大 11:13：「这个是还没处理到位么」） | 🔧 **2026-12-03 11:2x~12:0x 已施工**：`spec.Shell` 为空时用壳侧注入的 `WISHFUL_SHELL` 补位（`terminal:start` 根本不带 shell，于是候选链第二项 `powershell.exe` 直接命中）。新增 `Terminal/TerminalShellPreference.cs`（纯函数，不读环境）+ `ShellPreferenceChecks.cs`（13 条断言，因 500 行门禁单独成文件）。**补位点前置到 `TerminalManager.Create` 入口**：账本 Shell / 派生标题 / 真起的进程必须是同一个值。门禁：`typecheck` 零错、`--csharp-only` 48/48、`--ts-only` 131/131、`ci:checks` 通过。✅ **2026-12-04 13:58 老大验收通过**（agent 的 `terminal:start` 入口） |
| [T-571](requirements/T-571.md) | **终端输出不再「事后剥锚点」**：给模型一份独立视图，显示与数据分家（老大 15:01：「不要剥数据。这个怎么加规则都是错的，总会有新情况，最好就是显示和实际数据分开」） | ✅ **2026-12-03 已施工 + 真机复验通过**：新增 `Terminal/TerminalScaffoldRegistry.cs`，写入时登记 token + 原样命令行 + 原始命令；`read` / `start` 两个出口统一走 `Scaffolds.Strip()`；`StripMarker` 与正则 `MarkerShape` 已删。**真机拓出一个单测覆盖不到的缺陷**：PSReadLine 的 inline prediction + `\r` 重绘把回显拆成多段，整行等值比不中 → 补 `IsEchoRemnant` 判据（含命令原文 + 锚点后无实质内容）。**181 条断言全过**；两轮反证均成立。剩：无 |
| [T-573](requirements/T-573.md) | **给 agent 的数据与给用户渲染的终端，必须是两份** —— 根因不是「少了一条 ANSI 规则」，而是 agent 那份数据天生就是渲染流的切片 | 🔧 **刀 5/6 已落（12-03 16:1x / 17:5x）**。刀 5：不往 shell 塞任何东西（锚点退役）、出口零处理。刀 6：**是否复用由参数决定** —— 带 `terminalId` 就写进那个 tab，不带就新建，不猜「命令还在不在跑」（17:45 实测「同一条命令跑两遍」就是这个猜法造出来的）。C# 137 断言 / TS 130 项门禁全过，反证已做。✅ **2026-12-04 13:58 老大验收通过**（11:53/11:54 dev 日志：带 id 写进原 tab、不带各开一个） |
| [T-574](requirements/T-574.md) | **同 title 的两个 tab 无法区分**（agent 新建 tab 标题撞名） | ✅ **已实施（12-04 08:5x，双轨）**。老大 08:21 定案：「如果是给了相同 title 的情况下，后来的默认加 (2) 这种序号呗」。三条口径：不撞名不动 / 取最小空闲序号（中间号空着就填，不跳到 4）/ 作用域按 `sessionId`。边界：空标题不造名字、无 sessionId 不参与去重、大小写与空格不折叠、已退出未回收的仍占名。13 + 13 条断言，两边反证均成立。剩：dev 里开两个同名 tab 看一眼 |
| [T-577](requirements/T-577.md) | **右侧文件树搜索只搜得到浅层，深处的中文文件名搜不出来**（老大 12-03 18:16） | ✅ **已实施（18:3x）**。根因实测钉死：`fs:search-files` 的 `limit` 是**访问条目数**（200）而不是命中数，而目录也计入、遍历是字母序深度优先 —— 前 200 条永远是浅层，`docs` 下两个中文文件分别在第 773 / 921 个，永远到不了。**与中文无关**。另修：前端传的 `limit` 一直没人读（硬编码 200）。`test:rust` 627 过（含 2 条反证），`ci:checks` 130/130。✅ **2026-12-04 13:4x agent 面板层实测通过**：dev 右侧「文件」面板搜「真机核对表」，命中 4 级深处的 `docs/archive/main-repo/plans/iter-v3-5/真机核对表.md`（命中项 `title` 带全路径，排除了同名浅层文件） |
| [T-575](requirements/T-575.md) | **终端会话中途 not found + worker 重启**（`term-0c53d431`，12-03 17:41） | 🔧 **取证已落（12-04 08:5x），待下一次现场定案**。不猜修：not found 时记「失效 id + 出错命令 + 本进程启动指纹 + 当前账本清单」，三条成因各有一个判据；worker 启动落一行指纹（时刻 + PID）。`read`/`start`/`input` 三处都记（只记 read 会漏掉「写不进去」那种现场）。拆出 `TerminalModule.Helpers.cs` 顶住 500 行门禁。反证已做（去掉指纹即红） |
| [T-576](requirements/T-576.md) | **免费对话窗顶部不要图标与「免费对话」标题**（老大 12-03 17:59：「顶部的图标和免费对话这个标题不要」） | 🔧 **代码 + 门禁已完成（12-03 18:5x）**。那一条是**系统标题栏**（本窗建窗时没有 `decorations(false)`，与主窗/剪贴板窗不同），改法：无边框 + 站点 tab 条当拖动条 + 窗口控制通道改成「作用于调用者窗口」（原写死 `get_window("main")`）。`typecheck` / `cargo check` / `ci:checks` 130÷130 全过。✅ **2026-12-04 13:58 老大验收通过** |
| [T-578](requirements/T-578.md) | **内置浏览器「前往」「刷新」点了没反应** —— 壳侧 `<webview>` polyfill 缺 `reloadIgnoringCache` | ✅ **通道级已验（12-03 19:0x）**：新增 `pane:reload-ignoring-cache`（CDP 禁缓存→reload→恢复）+ shim 方法，并补「声明 vs 实现」对账套件与 `scripts/probes/probe-reload-ignoring-cache.mjs`（数 `did-start-loading` 增量，带 `--counterproof` 反证）。`ci:checks` **131/131**。✅ **2026-12-04 13:58 老大验收通过**（刷新与前往均真生效） |
| [T-581](requirements/T-581.md) | **需求没有统一登记入口**：447 份单散在 14 个迭代目录里，「还欠哪些」只能挨个打开看；老大 09:24 再定口径：**新需求落公共池，一个迭代只做少而专的事**（老大 12-04 09:06、09:15、09:24 三次改口径） | ✅ **已实施（09:2x 首版，09:3x 后补公共池）**。新增 `scripts/requirements-index.mjs` + `docs/REQUIREMENTS.md`：「总体数字 → 待办清单 → 公共池 → 按迭代 → 历史只给数」，历史单**不列**。新增公共池 `docs/requirements/`（`README.md` + `_TEMPLATE.md`，池单**不重复计入待办三栏**）。关键口径：待办看**单据自己是否还欠着**，不看它所在迭代收没收口（第二版按迭代筛是错的 —— t3-iter-11 一收口就把 T-496/T-510 藏进了历史）。加硬校验：`已结+待验收+未开工+公共池+需确认+历史写不清 == 总数`，不平就报错。顺带拓出两份 plan.md 收口漏改状态行（iter-7 / iter-11），已订正 |

| [T-583](requirements/T-583.md) | **内容暴涨后失去贴底跟随**：滚动条不动、新内容在下方被遮挡继续长（老大 12-04 10:09，T-566 方案 A 的衍生缺陷） | ✅ **已收（2026-12-04 13:36，与 T-566 一并）**。落地的是 §4.1 **预留高度**（`BOTTOM_RESERVE_PX = 240`，流式期留白 / 执行结束归零，`786f8a7`）—— 留白由布局给，不进跟随算式，不产生第二动作。**刀 1（判据换输入驱动）/ 刀 2（A/B/C 定案）未做，本迭代不做**：观感已收，再动跟随核心判据风险大于收益；复发时按单据 §四 执行。 |

> **T-572 已撤销**（老大 15:2x：「本身并发开两个没毛病啊」）。
> 并发两条同命令各开一个 tab 是**合理行为**，不是竞态缺陷 —— 我当时把「单飞」当成了预期，
> 实际上 agent 并发发两条独立命令本就该各有一个终端。单据已删。

## 三、刀序

| 刀 | 内容 | 为什么排这里 |
|---|---|---|
| 0 | **探针**：worker 里起一个**独立的** MiniPty 会话，不碰现有终端。只量三件事（敲键往返、PSReadLine/历史/Ctrl+C 语义、打包增量），并把「怎么跑」做成一条可重复命令 | ✅ **已落地 2026-12-02**（未碰 worker：探针独立成工程，避免污染基准）—— 三项全过，见 [`design/terminal-dual-track-probe.md`](design/terminal-dual-track-probe.md)。带出两条硬事实：in-box 下换库**不会**变快（P50 16.1 vs 17.5 ms），接线前 AOT 增量 **≈ 0** 且无原生文件（真接线后的数字见刀 2 行） |
| 1 | **后端接口抽层**：把「终端会话」抽成后端契约，node-pty 原样搬进旧实现（行为零变化），MiniPty 空实现先接上 | ✅ **已落地 2026-12-02** —— `src/host/terminal/terminal-backend.ts`。接触面比预想窄得多：只有 `spawn/write/resize/kill/onData/onExit` 六项，无一处依赖 `pty.pid`。三个为 RPC 后端留的口写在文件头（`spawn` 是 async、写类方法保持同步、退订返回函数）。验证：`typecheck:node` 绿；sidecar 打包 **665 → 666 模块 / 8175.8 → 8177.1 KB**（只多出新文件本身，node-pty 仍在外置集）；`ci:checks` 132/132 |
| 2 | **MiniPty 后端实例化**（in-box ConPTY，不引额外原生二进制）：会话表 / seq / 输出回放 / 哨兵解析 / 按发起方路由 | ⚙️ **2a ✅ 2026-12-02、2b ✅ 2026-12-02（含契约对齐）、2c ✅ 2026-12-03**（[`design/t539-blade2-pty-sessions.md`](design/t539-blade2-pty-sessions.md)）。2a = C# 会话表与 64 KB 字节环缓 + `tests/WishfulClaw.TerminalPtyRegistryRegressionTests`（现 73 断言），**不接线**；刻意没引 MiniPty（体积对账归 2b）。2b = 真 shell（MiniPty 1.7.1）+ 7 个 `terminal/*` 命令 + `terminal:created/output/exit` 反向帧 + 返回形状按 TS 逐条对齐，**仍然不接壳**（默认后端还是旧 node-pty，渲染层一行没改）。体积真接线后重跑：exe **19.19 → 19.59 MB**、非 pdb **21.07 → 21.47 MB**、零新增原生 DLL —— 0.40 MB 是 ConPTY 双轨的全部代价。**2c（12-03）**：壳侧 `terminal:*` 按 `WISHFUL_TERMINAL_BACKEND` 双后端分流（双轨期临时默认 worker，一行 env 回退），`adapt` 对齐的是 TS handler 形状而非 worker；C# 补 `terminal/start` / `terminal/stop` 两条反向（`CreateWithCommandAsync` 会等命令真的敲进 shell 再回 tail）；反向三条在 `reverse.rs` 读**同一个**判定。取证：底栏 xterm 在 dev 壳里画出 `PowerShell 7.7.0` 提示符、正向六条探针全绿、`ci:checks` 132/132。**2c 前置差异清单在 design §七**。关键一条 —— **不许让 sidecar 去连 worker**（会变四跳）；正确形状是 `渲染层 → 壳 → worker` |
| 3 | ~~壳侧路由按后端分流~~：`terminal:*` 事件两种来源合成同一路，白名单 / `reverse.rs` / renderer 订阅三处对齐 | ✅ **2026-12-03 随 2c 一起落地** —— 正向在 `terminal.rs`、反向在 `reverse.rs`，两处调同一个 `terminal::backend()`；事件名白名单（`events.rs` ↔ `MESSAGEPACK_EVENT_CHANNELS`）未动，`terminal:created/output/exit` 本来就是同一批名字 |
| 4 | **设置开关**：系统 → 实验，切后端（默认旧），切换后新 tab 走后端 | ✅ **2026-12-03 10:0x 已落**（叫「设置 → 系统 → 终端后端」，不在「实验」——这一页已经有两个运行时段落）：`settings/general.json` 的 `wishfulclaw-settings.state.terminalBackend`（`worker` / `sidecar`），壳侧 `terminal::backend(data_dir)` 读它，**env `WISHFUL_TERMINAL_BACKEND` 优先级最高**。读一次就缓存（会话一旦起在哪边就不能换边），所以 UI 写的是「重启后生效」。默认仍是 `worker`（老大 12-03 定的临时值），想改回 `sidecar` 只需改 `DEFAULT_TERMINAL_BACKEND` 一个常量 |
| 5 | **双轨验收**（不是代码刀）：`terminal:list` 两边 tab 都看得见、不串号；PSReadLine / 中文 / 粘贴守卫 / `Ctrl+C` 逐项对砂 | ⏸ **未闭环（2026-12-04 14:09）**：老大「T-539 刀 5 这个观测不了一点」—— 缺可观测手段，移交 t3-iter-16 先定「怎么算看见」 |

## 四、待决策

| # | 问题 | 影响 |
|---|---|---|
| 1 | ~~本轮目标选 A / B / C / D~~ | ✅ **已定（16:58 老大）：T-539 双轨** —— 旧的先不动，新的并存 |
| 2 | ~~T-547 三条修法选哪条（模板化 / 相对化 / 提交物移出仓库）~~ | ✅ **已定（12-02 晚）：模板化** —— 另两条要么靠隐含前提（makensis 的 cwd），要么丢掉门禁的比对对象 |
| 3 | ~~3 条既有 C# 红清不清（清要先定「断言改成什么才算对」）~~ | ✅ **已清（20:1x）48/48** —— 逐条取证后没有一条是产品代码错：`ShellSelfGuard` 从未编进 `tests.sln`（编进去 40 断言全过）；`Goal` 的 Read 断言停在 T-538 刀 3 之前；`RequestBuildAllocation` 的夹具超过 T-537 刀 2 的出口预算。细节见 `changelog.md` |
| 4 | t3-iter-14 的 `main`（本地 ahead 47）与 tag `work-clean-machine-20261202` 还没推上去 | 不推就一直差一截；**推送由老大发起（D-007）** |
| 5 | ~~**本机找不到 `pwsh.exe`**（PATH / ProgramFiles\PowerShell\7 / WindowsApps 三处都没有），但老大 12-02 说装过 7 并选了~~ | ✅ **已解（2026-12-03）**：pwsh 7.7.0 落在**数据目录** `.wishful-work\runtime\pwsh\7.7.0\pwsh.exe`（T-527 壳托管那条路），所以三处系统位置都搜不到——它本来就不往系统里装。agent 的 shell 现在跑的就是 7.7.0 |
| 6 | ~~刀 2c 的哨兵口径怎么定~~ | ✅ **12-03 agent 自定，老大可一行推翻**（方案见 `changelog.md` 同名条目）：**双轨期不写第三份正则，也不复用 shell** —— C# 的 `terminal/start` 一律新开终端并回 `reused:false`，`commandRunning` / `commandExitCode` 两个字段先不报；`read` 仍靠增量游标给真输出。代价：同一命令重复 start 会多开 tab（不复用），模型无法从「命令跑完没有」判断要不要再 read —— 但都是**多余一个 shell**，不是错数据。反对的代价对照写在条目里；不认可就设 `WISHFUL_TERMINAL_BACKEND=sidecar` 回到旧路 |
| 7 | ~~**T-563 微信扫码**~~ | ✅ **已结（2026-12-04 09:41 老大：「已经扇码确认过了」）** —— 画码与真响应均闭环 |
| 8 | ~~**T-564 删不删 `resolve_node()` 第 4 顺位（吃系统 PATH）**~~ | **已入公共池**（todo 2026-12-04 14:0x）：本轮不拍，开工时与 T-580 一起定 |
| 9 | **T-539 刀 4 的默认值**：双轨期默认 `worker` | ⏸ **移交** —— 刀 5 未闭环，默认值不动（改回去的先决条件是「确定可用」，现在还谈不上） |
| 10 | ~~**T-571 内存增长能不能接受**~~ | ✅ **已定（2026-12-03 15:05）**：不复制整份缓冲，只存写入时登记的原样字符串（≈ 十几 KB／会话）。原始字节缓冲仍是一份 |
| 11 | ~~**T-571 本迭代做还是下迭代**~~ | ✅ **本迭代做**（老大 15:05：「根据开发工作流推进，本迭代处理」） |
| 12 | ~~**T-573 用户数据里的 ESC 要不要保留**~~ | ❌ **已作废（老大 15:27）**：「用户数据里面的东西不用管，我们不需要做数据清洗」。不用问，不碰 |
| 13 | ~~**T-573 走 A 还是 B**~~ | ✅ **已定（老大 15:29）**：走 **B**，且重申「不需要清洗数据 也不需要剥离这些」 → B 落地为**区间切分**，不是更聪明的 Strip |
| 14 | **T-573 区间外的提示符要不要一起去？** | 现按「不碰」处理。若要连提示符也不给模型，得认提示符形态 —— 与「不猜形态」相冲，需老大定 |

## 五、范围边界

本轮**明确不做**的：

- 验收结账没结论前，不开新功能面；
- **不删旧终端一行代码**（`terminal-handlers.ts` / `terminal.rs` 原样保留，默认继续用它）；
- 不引入 out-of-band ConPTY 的两个原生二进制（`conpty.dll` + `OpenConsole.exe`）—— 先走 in-box，打包增量为 0，等双轨跑顺再谈；
- 不碰插件市场自身的 UI 与目录源（老大 2026-12-02 16:29：「市场本身的显示我们管不了」）；
- 不为「能构建」把绝对路径换成这台机器的另一个绝对路径。

## 六、门禁基线

t3-iter-14 收尾实测，本轮**不得低于**：

| 项 | 命令 | 基线 |
|---|---|---|
| **本迭代收尾实测（2026-12-04 14:1x）** | `ci:checks` / `--csharp-only` / `check-version` | **132/132（208.5 s）、48/48、六处一致 2.0.12** |
| 全量门禁 | `npm run ci:checks` | **132/132** exit 0（105.5 s） |
| Rust 测试 | `npm run test:rust` | 全绿（t3-iter-14 单独跑为 625 条，24.5 s） |
| C# 测试 | `npm test -- --csharp-only` | **48/48**（2026-12-02 20:1x 起；此前基线 43/46，3 条既有红已结清） |
| 版本守卫 | `node scripts/check-version.mjs` | 六处一致（收尾后为 2.0.12） |
| NSIS 模板 | `node scripts/check-nsis-template.mjs` | 通过；**出包后模板 `VERSION` 会落后，须手动同步** |
| 出包 | `npm run build:tauri:bundle` | 不得回退到 `--nsis-only` |
| 干净机探针 | `node scripts/probe-clean.mjs --fresh` | 涉及「换机器才露」的改动必须过一遍 |

## 七、移交下一轮

**已移入公共池（不在本迭代范围，勿重复挂单）**：

| 单 | 一句 | 池内分工 |
|---|---|---|
| [T-564](../../requirements/T-564.md) | 启动链自己检索本机 node（探测 → 试跑 → 失败引导安装） | 与 T-580 合并施工 |
| [T-579](../../requirements/T-579.md) | 时间轴详细两处调整（浮层收起 / 极简档折叠块 + 限高） | 独立 |
| [T-580](../../requirements/T-580.md) | pwsh 优先用本机已装的那份 | 只做 pwsh 半边 |
| [T-586](../../requirements/T-586.md) | dev 构建日志等级**不看设置页**（`apply_level_for_build` 强制 debug） | 先拍 A / B / C |

**留在本迭代单据里、未闭环的（下一轮接手，当“已过”处理就是假账）**：

| 单 | 现在到哪 | 下一轮第一件事 |
|---|---|---|
| T-539 | 双轨已交付（刀 0–4），刀 5 观测不了 | 先给「两条后端都看得见」一个**不靠肉眼**的读法（例如 `terminal:list` 回执里带后端名），再谈验收 |
| T-560 | 安装器灰边取证完成 | 拿那台机器的 `installer-frame-probe.ps1` 输出，或装一次 |
| T-575 | `not found` 取证已落 | 等现场；复发时按单据三条判据定案 |
| [T-547](requirements/T-547.md) | NSIS 模板化已落 | ✅ **本次收尾已完成跨实现对账（52 条 `File` 一致），已结** |
| 承接 12 条里的 9 条 | T-545 / T-548 / T-551 / T-552 / T-554 / T-555 / T-557 / T-558 / T-559 | 逐条看 §2.2「收尾结论」列，别重新考古 |
