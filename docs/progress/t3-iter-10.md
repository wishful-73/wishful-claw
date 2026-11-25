# t3-iter-10：市场路由断链与迭代 9 移交欠账

- 状态：**✅ 已完成，已合并 main**（2026-11-20 开，2026-11-25 收尾）
- 版本：`2.0.5`
- Tag: `work-plugin-contract-20261125`
- Commit: 合并 `--no-ff`，见 tag
- 分支：**`dev/t3-iter-10`**（从 `main` 的 `a4defbe` 切出 = t3-iter-9 收尾 merge；已合并，已删）
- Plan: [`docs/plans/t3-iter-10/plan.md`](../plans/t3-iter-10/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-10/changelog.md)
- 需求编号：**T-452 起**
- 迭代定位：**不接新功能，先补漏网的正式包 bug，再销迭代 9 移交的账。**

## 为什么开这个迭代

迭代 9 收尾出包 2.0.4，老大装上后立刻撞上一个它没覆盖到的真 bug：正式包打开 DSH市场，
界面渲染正常，目录报 `the catalog response carried no data`。同一个插件、同一份 `client.js`
在 dev 壳里是好的 —— 说明迭代 9 的「市场端到端已通过」是在 dev 里通过的，**正式包这一路没验过**。

这是漏网，不是新需求。

## 本迭代新增

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-452](../plans/t3-iter-10/requirements/T-452.md) | 正式包 `/dsh-market/*` 没人认领，目录永远「carried no data」 | ✅ 已验收（`5ff7338`；单测 14/14、typecheck exit 0、115/115、dev 真机目录 509 页出得来） |
| [T-454](../plans/t3-iter-10/requirements/T-454.md) 刀 1 | `list_global_dispatches` 分页（`limit`/`offset`/`total`） | ✅ 已实施（2026-11-21；新套件 10 条断言，`npm test` 160/160） |
| [T-454](../plans/t3-iter-10/requirements/T-454.md) 刀 2 | `global_task_dispatches` 加 `artifacts`（产出物：commit / 文件 / 实核结论） | ✅ 已实施（2026-11-21；新套件 9 条断言，`ci:checks` 116/116） |
| [T-454](../plans/t3-iter-10/requirements/T-454.md) 刀 3 | 新增只读 `get_project_status`（按项目聚合进度 / 阶段 / 最后一笔 commit / 在跑的单） | ✅ 已实施（2026-11-21；18 条断言，297 断言全过） |
| [T-455](../plans/t3-iter-10/requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed_Generic` 取证：排除面收紧 + 并发压测 + 异常日志诊断点 | 🔍 已取证，降级观察项（2026-11-21；压测 0 复发，Cron 回归 50 条 parent checks 过） |
| [T-454](../plans/t3-iter-10/requirements/T-454.md) 刀 4 | 压缩前进度快照落到项目 `.wishful-work/notes/progress-snapshot.md`，摘要留锚点 | ✅ 已实施（2026-11-21；19 条断言，316 断言 + 压缩回归 278 全过） |
| [T-453](../plans/t3-iter-10/requirements/T-453.md) | `uiConversation` 桩不再被门面误判成 Cordis Context | ✅ 已实施（2026-11-21；5 条断言，人眼判据 2026-11-22 实测无命中，待老大确认） |
| [T-456](../plans/t3-iter-10/requirements/T-456.md) | 崩溃按「插件 × 座位」收敛：一处原因不再糊满屏 | 🔧 已实施（2026-11-22；`test:slot-registry` 21/21、`ci:checks` 116/116，**待真机验收**） |
| [T-475](../plans/t3-iter-10/requirements/T-475.md) | 扩展的 `cordis.patch.yml` 补丁行从不装载（壁纸库路由整族 404） | 🔧 刀 1+2 已实施（2026-11-24；路由 9→52、`/inventory` 200、9 行全绿；刀 3 拆 T-479） |
| [T-477](../plans/t3-iter-10/requirements/T-477.md) | 宿主不发 `command/executed`（市场 `/find-plugin` 永不响） | ❌ 不做（2026-11-24 取证改判：`commands.register` 是空壳，无事实源可发；代价写 backlog §五） |
| [T-478](../plans/t3-iter-10/requirements/T-478.md) | 壁纸引擎右侧栏 tab 出不来：缺 3 服务 + 1 座位 | 🔧 两刀已实施（2026-11-24；`test:dsh-right-sidebar` 8/8，dev 实测「壁纸」tab 出现且点开有内容、`Ctrl+Alt+W` 可开可关） |
| [T-479](../plans/t3-iter-10/requirements/T-479.md) | 行级启停：单独关掉一条 patch 行 | 📋 已登记（P2，T-475 刀 3 拆出，当前无消费方） |
| [T-480](../plans/t3-iter-10/requirements/T-480.md) | 插件页座位族 5 个 + 服务 3 个（`agents` / `codeRuntime` / `approval`） | 📋 已登记（P2；刀 0 = 老大已定「插件页走市场全页」，前置是 T-481） |
| [T-481](../plans/t3-iter-10/requirements/T-481.md) | agent 自己写插件、装给自己用（市场装不了本地目录，agent 侧无安装工具） | 🔧 实施中（P1；刀 1 契约文档 + 刀 2 `ExtensionInstall` 已落地并在 dev 真机装成一次；判据 1 待老大手验） |
| [T-482](../plans/t3-iter-10/requirements/T-482.md) | 从本地目录装插件必然失败（npm 建链接 / 收尾只认实体目录）+ 纯 host 半插件卸载不掉 | ✅ 已实施（P1；dev 实测装成 / 卸载都通，四处痕迹全清） |
| [T-483](../plans/t3-iter-10/requirements/T-483.md) | 插件注册的快捷键（壁纸引擎的 `Ctrl+Alt+W`）在设置页看不见、也关不掉 | 🔧 已实施（P1；覆盖层 + 设置页「插件快捷键」一段，dev 实测落盘；改键未做） |

## 待拍板的路

台账已立：[`backlog.md`](../plans/t3-iter-10/backlog.md)（2026-11-21）。逐条带坐标与严重度。

| 类别 | 条数 | 状态 |
|---|---|---|
| 真 bug（**T-453 / T-454 / T-455**） | 3 | ⏳ T-454 刀 1 ✅；余下待老大点单 |
| 验收债（28 + 3 条判据） | 31 | ⏳ 待排期 |
| 待决策 | 3 | ⏳ 老大未答 |
| 已拼板出局 | 3 | a 已由 T-444 关闭；b 不处理；d 已核实作废 |

2026-11-21 老大口径：

- **b（微信重复投递）不处理** —— 「之前说的重复投递是其它的情况，已经处理过的」。
- **d（插件压缩会话）已核实作废** —— 链路随主仓 S-292「删命令」早已删除，
  `DbMessageCompactTools.cs` 只剩 `UsageStats`，全 src 搜 `messages-compact-session` / `CompactSession` /
  `TryCompactMessageContent` **0 命中**；dsh 插件宿主侧也无压缩能力出口。
  界面「压缩会话」主路径完好（`use-chat-actions.ts:593` → worker `agent/compress-context`）。
  若指的是某个具体插件上的按钮，需点名后再立单。
- **其它先登记不动手**。

三条真 bug 已按模板立单（六节齐备：现象 / 根因 / 影响面 / 修法 / 验收判据 / 不做什么）：

| 单号 | 一句话 | 根因状态 |
|---|---|---|
| [T-453](../plans/t3-iter-10/requirements/T-453.md) | `uiConversation` 桩被门面误判成 Cordis Context | 已定位到行（dev 日志 3 处实证） |
| [T-454](../plans/t3-iter-10/requirements/T-454.md) | 全局任务无单一事实源 | 四项根因已逐条定位；**刀 1 ✅ / 刀 3 形态已定 / 刀 2·4 待做** |
| [T-455](../plans/t3-iter-10/requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed` | **未定位**，已写排除项与取证手段 |

另外 a（插件 `/api` 子路径）**不立单**：查证时发现已被 **T-444** 修掉并真机验过三条判据。

### 10:1x T-452 遗留：文件体量红灯已清

`client-plugin-boot.ts` 被 T-452 顶到 508 行，`check-file-size` 红在「无标记 1」。
已把路由转接（路由表缓存 / `/<包名>/…` / `/api/*` 兜底）拆到 `client-plugin-routes.ts`：
**267 + 196 行**，无反向依赖、无新增中间层。
验证：`check-file-size` exit 0（无标记 0）、`typecheck` 三面全过、`npm test -- --ts-only` **115/115**。
同步改了 a 条失效的旧行号，以及 `backlog.md` 里误把 T-453 当空号的笔误。
**改动已随本迭代提交**（`eebf5a8`，与 T-454 刀 1 分两笔走）。

### 13:2x T-454 刀 1：分页落地

老大拍板「把分页搞起，避免被截断，其它按推荐登记」。

- **DB 层**：`DbGlobalTaskDispatchTools.List` 接可选 `limit`/`offset`。传了 `limit` 才回
  `{ dispatches, total, limit, offset }`；不传保持裸数组（任务板与旧测试按数组读）。
  过滤条件抽 `BuildFilter`，COUNT 与 SELECT 共用；`limit` 夹到 500。
- **模型入口**：`list_global_dispatches` 不传 `limit` 时补 50；`limit: 0` 是显式要全量的逃逸口。
- **刀 3 形态定案**：只新増 `get_project_status`，不给 `list_global_tasks` 加 `summary: true`；
  按项目聚合 `stage` / `progress{done,total}` / `lastCommit` / `activeDispatches` / `updatedAt`。
  刀 2（`artifacts` 列）是 `lastCommit` 的数据源，顺序不变。
- **验证**：`dotnet build` 0 错 0 警；新增 `RunDispatchPagingSuite` 120 条造数 / 10 断言全过；
  `npm test` **160/160**；`check-file-size` 无标记 0；`typecheck` exit 0。

### 14:5x T-454 刀 2：产出物列落地

刀 3 要读 `lastCommit`，它没有数据来源 —— 先补这一列，再谈聚合。

- **DB 层**：`global_task_dispatches.artifacts`（TEXT，JSON 数组文本）。新库建表直接带列；
  老库靠 `EnsureColumn` 补，老行留 `NULL`，不回填。
- **写入校验**：`Create` / `Update` 都过 `ValidateArtifacts`，非 JSON 数组当场拒；`patch.artifacts = null` 是明确的清空。
- **只加在任务派活表**：`global_message_dispatches` 不动，它的 mapper 也不读这列（那张表没有）。
- **验证**：`dotnet build` 0 错 0 警；`RunDispatchArtifactsSuite` 9 条断言全过；`ci:checks` **116/116**。
- **坑**：wire 序列化「null 不写字段」，空 `artifacts` 在回包里没有 key，测试要用 `TryGetProperty`。

### 15:4x T-455：日志里的「错误」其实是资源键

`DbCronTools.List failed: ObjectDisposed_Generic` 这句挂了快一天，谁都以为是条能读的错误。
它不是：AOT 打包把 CoreLib 的本地化资源裁掉了，`ex.Message` 退化成资源键名。
带 ObjectName 的那条（`ObjectDisposed_ObjectName_Name, SQLitePCL.sqlite3`）同理。

所以这一单的实际价值分两半：

- **排除面收紧**：`new SqliteConnection` 全仓只一处、所有连接都 `using`、`ExecuteReader` 八个调用点
  全部 `using`、无 `ClearPool`、`Initialize` 有锁 —— 假设 C 出局；
- **加了一层能查的日志**：`WorkerLog.ErrorException` 输出类型名 + 内部异常链 + 堆栈，
  并把「长得像资源键的消息」标 `[resource-key]`。下次真复现，看堆栈就能落在 A 还是 B。

并发压测（16 读 + 4 写 × 3 秒 = 10046 读 / 1724 写）**0 次** `ObjectDisposed`，
说明日常并发不是触发条件；最可能是进程退出/重启的窗口，但没证据前不写结论，也不关连接池。

### 15:2x T-454 刀 4：压缩边界不再丢进度

`ProjectProgressSnapshot.TryWriteAndAnchor` 落在 `CompactAsync` 最前面，压缩摘要开头多一行
【项目进度快照 · projectId】：阶段 / 进度 / 最后 commit / **快照文件路径**。
快照本体写进项目自己的 `.wishful-work/notes/progress-snapshot.md`，压缩后哪怕摘要被再压一次，
顺着路径还能把「到哪一步了」原样捞回来。

刻意做成「失败也无所谓」：写盘失败只 warn、非项目会话与 SSH 项目直接跳过、不自动建库。
压缩是主链路，不能让一个副产物把它弄挂。口径直接复用刀 3 的 `DbProjectStatusTools.Get`，一处算两处用。

- **验证**：`dotnet build` 0 错 0 警；`Program.ProgressSnapshot.cs` 19 条断言；全套 **316** 条全过；
  压缩链路动了必须复跑 `CompactionSnapshotRegressionTests` —— 278 条全过。
  （坑：`dotnet run` 报 exit=1 是 PowerShell 把 stderr 的 WARN 当 NativeCommandError，直接跑 exe 是 0。）

### 15:1x T-454 刀 3：`get_project_status` 落地

- **新端点** `db/project-status-get`（`DbProjectStatusTools.cs` + `Entities/ProjectStatusEntity.cs`）：
  一次读回 `progress{done,total}` / `stage` / `last_commit` / `active_dispatches` / `updated_at`。
- **口径写死**：`done` 只认 `completed` + `completed_implicit`；零派单不编 `stage`；
  `last_commit` 只从 `artifacts` 里找 `kind=commit`、不跨项目借。
- **只做一份**：聚合在 DB 层，executor 只转发 —— 不做两套口径。
- **验证**：`dotnet build` 0 错 0 警；`Program.ProjectStatus.cs` 18 条断言；全套 **297** 条断言全过。

## 口径备忘

- 讨论态不改码不提交；只有说「动手」才切实施态。
- 一个需求一个 commit；迭代内不 push，收尾合 main + tag 才一次推。
- 发布流程照走（先出包 → 再跑门禁 → 再合并），只砍对外渠道；代理 agent 自己拉起，推完关代理。

## 收尾记录（2026-11-25）

| 项 | 做了什么 |
|---|---|
| 版本 | `2.0.4` → **`2.0.5`**（五文件六位置 + `installer.nsi` 的 `VERSIONWITHBUILD`；`dist-renderer` 由打包重建） |
| 门禁 | `npm run ci:checks` **125/125**（包后跑，版本守卫核到前端产物，五处一致） |
| 打包 | `npm run build:tauri:bundle` → `release/WishfulWork-2.0.5-x64-setup.exe`（37.61 MB），`release/` 只留当前版本 |
| 合并 | `dev/t3-iter-10` → `main`（`--no-ff`，`3099b41`） |
| Tag | `work-plugin-contract-20261125` |
| 推送 | `main` + tag 已推远程（推时临时带 `-c http.proxy=…`，未写全局配置） |
| 代理 | 按 2026-11-25 新口径关闭：**退出 `clash-verge` 软件本体，不碰 `clash_verge_service`**；实测退出后 `verge-mihomo` 随之退出、7897 无监听 |
| 台账 | `docs/PROGRESS.md` 补本迭代行；`manual-verification.md` 新增「F.2 插件体系」12 条待手验；能力账见 `docs/platform-ledger/` |
| 移交 | 4 项（T-481 判据 1 / 验收债 / 口径观察项 / 三条待决策），细节见 `plan.md` §六 |
| 分支 | `dev/t3-iter-10` 已删；`dev/t3-iter-6` 为更早欠账，未动 |

> 收尾后仍有 3 张单未完全结案：T-481 判据 1（agent 自己写插件装给自己）只能在**新包后的 agent 会话**里验；T-456 / T-453 判据待真机人验。
