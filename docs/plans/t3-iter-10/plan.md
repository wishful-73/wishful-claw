# t3-iter-10：市场路由断链与迭代 9 移交欠账

> 分支：**`dev/t3-iter-10`**（2026-11-20 从 main `a4defbe` 切出）
> 状态：**🔧 进行中**
> 日期：2026-11-20 →｜新增需求从 **T-452** 起
>
> **目录**：一、为何开这一轮｜二、刀序｜三、移交欠账清单｜四、范围边界｜五、门禁基线

## 一、为何开这一轮

迭代 9 已收尾出包（2.0.4，tag `work-dsh-market-20261120`），但老大装上正式包之后立刻撞上一个
**迭代 9 的验收没覆盖到的真 bug**：

> 正式包打开 DSH市场，界面渲染正常，目录却报 `the catalog response carried no data`。

dev 壳里同一个插件、同一份 `client.js` 目录出得来 —— 这正说明迭代 9 的「市场端到端已通过」
是在 dev 里通过的，**正式包这一路没验过**。这不是新功能，是漏网。

所以这一轮不接新功能：先把这个断链补掉，再把迭代 9 明确移交的账逐条销。

## 二、刀序

| # | 单 | 一句话 | 状态 |
|---|---|---|---|
| 1 | [T-452](requirements/T-452.md) | 正式包 `/dsh-market/*` 没人认领，目录永远「carried no data」 | ✅ 已验收（`5ff7338`） |
| 2 | [T-454](requirements/T-454.md) 刀 1 | `list_global_dispatches` 分页（`limit`/`offset`/`total`），不再一次吐 1MB | ✅ 已实施（2026-11-21） |
| 3 | T-454 刀 2-4 | 产出物列 `artifacts` / 只读 `get_project_status` 聚合视图 / 压缩前进度快照 | ✅ 全部已实施（2026-11-21），待真机验收 |
| 4 | [T-453](requirements/T-453.md) + [T-455](requirements/T-455.md) | 门面误判 Cordis Context（已实施待真机验）+ `DbCronTools.List` 偶发 `ObjectDisposed`（已取证、诊断点已落地、降级观察项） | 🔧 实施完成，待真机/真复现 |
| 5 | 待定 | 验收债 31 条（28 + T-426/T-443/T-447 三条判据） | ⏳ 待老大排期 |
| 6 | 待定 | 三条待决策（自制市场页退役 / `entries()` 返回范围 / primitives 视觉语言） | ⏳ 老大未答 |

### 2.1 为什么 T-452 必须第一刀

它是最外层的一道门：市场自己打不开，后面任何「市场里装的插件能不能跑」都无从验起。
而且它挡住的是**正式包**，不是 dev —— 开发时永远看不见，只有出包装机才暴露，
越晚发现越贵。

## 三、移交欠账清单

来源：`docs/plans/t3-iter-9/plan.md` §十，以及知识库 `D:\koda\Obsidian\05-WishfulClaw` 未处理条目。

> **逐条台账见 [`backlog.md`](backlog.md)**（2026-11-21 立）：本节只留摘要与拍板口径，
> 代码坐标、验收债批次、待决策清单、已知不支持都记在那份文件里，做掉一条改那边。

### 3.1 真 bug（已立单，待老大点单）

| # | 单号 | 项 | 位置 | 严重度 |
|---|---|---|---|---|
| ~~a~~ | — | ~~宿主路由没兜住插件的 `/api` 子路径~~ —— **已由 T-444 关闭**（`createConnectionRouteHandler` 就是兜这一层，2026-11-20 真机三判据全过） | `src/renderer/src/lib/plugins/dsh-host-routes.ts`、`client-plugin-routes.ts:204`、`client-plugin-boot.ts:197-200` | 已阴 |
| ~~b~~ | — | ~~微信渠道重复投递~~ —— **不处理**（老大 11-21：「之前说的重复投递是其它的情况，已经处理过的」） | 旧坐标 `src/hatch/…` 在本仓不存在，实际在 `src/host/channels/providers/weixin/weixin-service.ts` | — |
| c | [**T-454**](requirements/T-454.md) | 全局任务没有单一事实源（描述不更新 / dispatch 列表无分页 / 产出物无字段 / 压缩后无锚点）—— **四刀全部实施，待真机验收** | `DbGlobalTaskDispatchTools.cs:20-59`、`DbGlobalTaskTools.cs:120` | P2 |
| ~~d~~ | — | ~~插件「压缩会话」是 no-op~~ —— **已核实：链路随主仓 S-292「删命令」早已删除，本仓无残留、无可兼容对象**（详见 `backlog.md` §2.1） | `DbMessageCompactTools.cs` 现只剩 `UsageStats` | — |
| e | [**T-455**](requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed_Generic`（纯 `SELECT`，进程不崩）—— **已取证：排除面收紧，降级观察项；异常日志已改到可查** | `DbCronTools.cs:15`、`DbService.cs`、`DbClient.cs` | P3 |
| f | [**T-453**](requirements/T-453.md) | `uiConversation` 桩被门面误判成 Cordis Context，插件激活被拒（报错文案把排查引向插件）—— **已实施**，人眼判据 2026-11-22 实测无命中，待老大确认 | `guard.ts:129-148`、`dsh-ui-conversation.ts:30-47` | P3，修法已定 |
| g | [**T-456**](requirements/T-456.md) | client 半声明了 12 个 dsh 客户端 inject 服务，本壳一个不提供，装载器「不拦安装」→ 渲染期整屏 `useSession is not a function`，每次启动刷数十条 ERROR —— **已登记，待老大点单** | `client-plugin-loader.ts:127-137`、`client-host.ts:283-321`、`client-graph.ts:260-270`、`dsh-platform-modules.ts:23-33` | P2 |

### 3.2 验收债（不是代码问题，是「改了没真人按过」）

| 项 | 卡在哪 |
|---|---|
| T-426 判据 2/3/4 | 5/6 只有单测 |
| T-443 判据 4 | 环境缺 550C |
| T-447 判据 3 | 交 UI 实测 |
| 28 条验收债（迭代 9 §五） | 一条未销，整批移交 |

批次明细与单据编号见 `backlog.md` §三；合计 **31 条**。

### 3.3 明确不修（口径已定，别再翻）

- `dsh-composer-plus` 的 host 半要 `sessionQuery` / `sessionController`（背后是 dsh 整套会话引擎）：不接，
  状态如实显示 `waiting`；
- `dsh-chubby-whale` 缺本机 Python + `edge_tts`：不内置 Python、不自动 pip install。

## 四、范围边界

- 不接新功能，只销账；
- 不改上游 `dshmarket`（用户的插件，版本随时会变）；
- 不伪造空 catalog 让界面「看起来正常」；
- 不碰官网 / 发布渠道（但**发布流程照走**，见 AGENTS 的三条口径：先出包 → 再跑门禁 → 再合并；
  代理由 agent 自己拉起；推完关代理）。

## 五、门禁基线

收尾时必须跑一遍，结果记进 `changelog.md`：

| 项 | 命令 | 基线 |
|---|---|---|
| 门禁总集 | `npm run ci:checks` | 待跑（迭代 9 收尾值 114/114；T-452 新增 1 个 `test:` 脚本，实际 **115/115 已过**） |
| 文件体量 | `node scripts/check-file-size.mjs` | **已跑绿**（2026-11-21：超行 66 / 豁免 60 / 待拆分 6 / 无标记 0；`client-plugin-boot.ts` 508 行已在 T-452 拆成 267 + `client-plugin-routes.ts` 196） |
| 版本一致性 | `node scripts/check-version.mjs` | 2.0.4（收尾时 PATCH +1） |
