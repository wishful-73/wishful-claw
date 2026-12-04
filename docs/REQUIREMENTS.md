# 需求总览

> **本文件由脚本生成，不要手改** —— 改了下一次运行就被覆盖。
> 重新生成：`npm run docs:index`（或 `node scripts/requirements-index.mjs`）。
>
> 真相来源永远是需求单本身，这里只是把它们的状态行**算**成一张表。
> 归类靠关键词匹配，认不出来的**不猜** —— 宁可让它进「需人工确认」。

共 **447** 份需求单；其中**未收口迭代**里 **122** 份：
✅ 已完成 76 ·
⏳ 待验收/待拍板 28 ·
📋 未开工 6 ·
❓ 需人工确认 12

## 一、未结清单（只看未收口迭代）

> 「还有哪些没推进」看这一节就够了。已收口迭代的单据在第三节，不混在这里。

### 1.1 ⏳ 待验收 / 待拍板（28）

| 单号 | 迭代 | 标题 | 状态 |
|---|---|---|---|
| [T-453](plans/t3-iter-10/requirements/T-453.md) | t3-iter-10 | T-453 · uiConversation 桩被门面自己误判成 Cordis Context，插件激活时被拒 | ✅ 已实施（2026-11-21）｜自动化判据全过，人眼判据已实测无命中（2026-11-22），待老大确认 |
| [T-454](plans/t3-iter-10/requirements/T-454.md) | t3-iter-10 | T-454 · 全局任务没有单一事实源：进度不聚合、dispatch 列表不可读、产出物无字段 | ✅ 四刀全部实施（2026-11-21）｜自动化全过，待真机验收 |
| [T-456](plans/t3-iter-10/requirements/T-456.md) | t3-iter-10 | T-456 · client 半缺服务照装照渲，渲染期整屏 TypeError（useSession is not a… | 🔧 已实施（2026-11-22）｜自动化全过，待真机验收 |
| [T-459](plans/t3-iter-10/requirements/T-459.md) | t3-iter-10 | T-459 · 插件（含 DSH 市场本体）装完之后怎么更新 —— 现在只能卸了重装 | 🔧 三刀已实施（2026-11-22，bd971d4 代码 / 2cc714c dev 真机实测），待老大真机点一次「更新」 |
| [T-460](plans/t3-iter-10/requirements/T-460.md) | t3-iter-10 | T-460 · 卸载插件不清 T-438 的投影 ⇒ 留下悬空 junction 与幽灵依赖 | ✅ 已实施（2026-11-22，6ba8bc7）—— 受控实验双判据通过（清残留 / 不误删），待真机验收 |
| [T-461](plans/t3-iter-10/requirements/T-461.md) | t3-iter-10 | T-461 · 市场里「停止」停不掉：entry 没有 update，fiber 又是死快照 | 🔧 已实施（2026-11-22），待真机验收 |
| [T-462](plans/t3-iter-10/requirements/T-462.md) | t3-iter-10 | T-462 · 市场「已安装」页只认得投影过的那一条 —— 门面登记没人补 | 🔧 已实施（2026-11-22），待真机验收 |
| [T-463](plans/t3-iter-10/requirements/T-463.md) | t3-iter-10 | T-463 · 市场提示「composer-plus 设置面板读不到配置」——真因是我们没提供 configForms… | 🔧 已实施待真机验收（2026-11-23 10:5x）—— 服务已进服务表，单测 7/7；剩下「面板上人眼看得到语言行」由老大定 |
| [T-464](plans/t3-iter-10/requirements/T-464.md) | t3-iter-10 | T-464 · 侧栏同一个市场两扇门 —— 内置「DSH市场」与市场插件自己的「插件市场」并存 | 🔧 已实施待真机验收（2026-11-23 11:1x）—— 运行时判据已落地，dev 壳实测侧栏只剩一条 |
| [T-465](plans/t3-iter-10/requirements/T-465.md) | t3-iter-10 | T-465 · 市场的「更多」菜单透明 + 已安装页卸载不掉 | 🔧 已实施，待真机验收（2026-11-23 11:2x） |
| [T-466](plans/t3-iter-10/requirements/T-466.md) | t3-iter-10 | T-466 · 自媒体工作台面板一句「工作台加载失败：未授权」 | 🔧 已实施，待真机验收（2026-11-23） |
| [T-467](plans/t3-iter-10/requirements/T-467.md) | t3-iter-10 | T-467 · 侧栏「插件市场」要排第一 | 🔧 已实施，待真机验收（2026-11-23 12:05） |
| [T-468](plans/t3-iter-10/requirements/T-468.md) | t3-iter-10 | T-468 · 插件读不到宿主的模型列表（llm / agentDefaultModel 一个都没给） | 🥩 已实施，dev 壳真机验证通过（2026-11-23 15:1x），待老大签字 |
| [T-470](plans/t3-iter-10/requirements/T-470.md) | t3-iter-10 | T-470 · --dsw-* 令牌口径：按「上游定义 + 插件实际引用」补，不再凭感觉补 | 🔧 已实施，待真机验收（2026-11-23） |
| [T-471](plans/t3-iter-10/requirements/T-471.md) | t3-iter-10 | T-471 · 座位名与上游 slot-catalog 对齐：11 个里 1 个是自造名，会话区 52 个只覆盖 3 个 | 🔧 刀 1 已实施；刃 2 待老大定范围（2026-11-23） |
| [T-474](plans/t3-iter-10/requirements/T-474.md) | t3-iter-10 | T-474 · 壁纸引擎的设置面板永远「宿主不可达」：插件把合成 req 当 Node IncomingMessage… | 🔧 已实施（2026-11-24），待老大真机点一次设置面板 |
| [T-480](plans/t3-iter-10/requirements/T-480.md) | t3-iter-10 | T-480 · 插件页座位族（5 个座位）+ 3 个服务（agents / codeRuntime / approva… | 🟡 部分落地（2026-11-24 登记；2026-11-25 刀 3 按「不做」关闭，口径入 backlog.md §五；剩刀 1 卡… |
| [T-482](plans/t3-iter-10/requirements/T-482.md) | t3-iter-10 | T-482 · 从本地目录装插件必然失败 —— npm 建的是链接，收尾只认实体目录 | 🔧 已实施，待老大验收（2026-11-24） |
| [T-489](plans/t3-iter-11/requirements/T-489.md) | t3-iter-11 | T-489 · 动态 CSS 预载失败（CORS）→ 聊天页整页崩 | 🧪 待真机验收（刀 1-2 已提交 e68fcbd / 7787a9c；刀 3 的自动部分全过，打包态验证等 2.0.6 出包） |
| [T-490](plans/t3-iter-11/requirements/T-490.md) | t3-iter-11 | T-490 · 一个插件取源码失败，整批插件都不装 | 🧪 待真机验收（2026-11-25 11:25；刀 1-3 已提交，单测 9/9，门禁 125/125） |
| [T-493](plans/t3-iter-11/requirements/T-493.md) | t3-iter-11 | T-493 · 插件设置页的图片全破：两个 HTTP 入口只给一个补了"转投官方 webServer" | 🔧 已修，待老大验收（2026-11-25 16:3x） |
| [T-495](plans/t3-iter-11/requirements/T-495.md) | t3-iter-11 | T-495 · dsh-composer-plus 设置面板「读不到配置」——不是插件的错，是我们 configFor… | 🔧 部分兑现 —— 值读得到了，但语言偏好没落盘（2026-12-01 假账核对后改写） |
| [T-501](plans/t3-iter-11/requirements/T-501.md) | t3-iter-11 | T-501 · 左侧栏不透壁纸：插件把 aside 钉成 93% 白面板 | 🔧 已实施，待老大验收（2026-11-26；改完当场看特写，老大回「现在就已经可以了」） |
| [T-513](plans/t3-iter-11/requirements/T-513.md) | t3-iter-11 | T-513 · 启动动画时序：主体先露出，动画才接管（T-502 的遮罩输在一个晚到的接口上） | 🔧 已实施，探针验收通过（2026-11-27 12:5x）；人眼观感待老大在 dev 壳里看一眼 |
| [T-561](plans/t3-iter-15/requirements/T-561.md) | t3-iter-15 | T-561 · 干净机探针把真实机器的注册表和快捷方式改坏了 | 🔧 施工中（t3-iter-15） —— §五 两步已落地并本机自证（2026-12-02 18:4x）；剩「真机跑一次 --run」待… |
| [T-573](plans/t3-iter-15/requirements/T-573.md) | t3-iter-15 | T-573 · 给 agent 的数据与给用户渲染的终端，必须是两份 | 🔧 刀 5 / 6 已落（12-03 16:1x / 17:48），待真机验收 —— 刀 1~4 的区间切分方向已被 §8.3 判退役，… |
| [T-577](plans/t3-iter-15/requirements/T-577.md) | t3-iter-15 | T-577 右侧文件树搜索只搜得到浅层，深处的中文文件名搜不出来 | ✅ 已实施，待真机验收（2026-12-03 18:3x） |
| [T-578](plans/t3-iter-15/requirements/T-578.md) | t3-iter-15 | T-578 内置浏览器「前往」「刷新」点了没反应 —— 壳侧 <webview> polyfill 缺 reloadI… | 🔧 已实施，待真机验收（2026-12-03 18:3x） |

### 1.2 📋 未开工（6）

| 单号 | 迭代 | 标题 | 状态 |
|---|---|---|---|
| [T-479](plans/t3-iter-10/requirements/T-479.md) | t3-iter-10 | T-479 · 行级启停：单独关掉一个 patch 行（不含客户端半边，已随 T-475 落地） | 📋 已登记（2026-11-24，从 T-475 刀 3 拆出） |
| [T-488](plans/t3-iter-11/requirements/T-488.md) | t3-iter-11 | T-488 · 插件市场只放官方市场 ——「已装未启用」被当成「崩了」，静默落到自制目录 | 📋 已登记（2026-11-25） |
| [T-496](plans/t3-iter-11/requirements/T-496.md) | t3-iter-11 | T-496 · agent/* 事件我们一次都没发 —— 插件的任务板/子代理状态永远是空 | 📋 已登记，❓ 待排期（2026-11-26 08:4x） |
| [T-510](plans/t3-iter-11/requirements/T-510.md) | t3-iter-11 | T-510 装配面收敛为「纯 cordis 树」：服务供应也变成条目，顺序交给 inject | 🔧 刀一/刀二已落地实测，刀三未开工（2026-12-01 假账核对后补状态行） |
| [T-579](plans/t3-iter-15/requirements/T-579.md) | t3-iter-15 | T-579 · 时间轴详细的两次调整：选中后浮层自动收起、极简档要「折叠块 + 顶部统计 + 高度上限」 | ⏸ 已登记 · 下迭代（t3-iter-16）处理（2026-12-04 08:43 老大明确「只登记需求 下个迭代处理」） |
| [T-580](plans/t3-iter-15/requirements/T-580.md) | t3-iter-15 | T-580 · node / pwsh 的路径要可配置，且优先用本机已装的那份，新机器别每次都得下载 | 📋 已登记（2026-12-04 09:00） |

### 1.3 ❓ 需人工确认（状态行认不出来）（12）

| 单号 | 迭代 | 标题 | 状态 |
|---|---|---|---|
| [T-455](plans/t3-iter-10/requirements/T-455.md) | t3-iter-10 | T-455 · DbCronTools.List 偶发 ObjectDisposed_Generic（SQLitePC… | 🔍 已取证，降级为观察项 + 诊断点已落地（2026-11-21）—— 根因仍未定位，但排除面已收紧、日志已改到能查 |
| [T-518](plans/t3-iter-11/requirements/T-518.md) | t3-iter-11 | T-518 · Trae「签到」点了没反应、「测试」点了没用 —— 归属判定 | 已取证，判定：均非我方缺陷（我方链路全部通；两条都是插件/上游侧行为） |
| [T-560](plans/t3-iter-15/requirements/T-560.md) | t3-iter-15 | T-560 · 安装器首屏外面那圈灰色边框 | 🔧 取证完成，代码未改（2026-12-02 18:1x）—— 本机 150% DPI / Win11 26300 像素级复现不出来： |
| [T-562](plans/t3-iter-15/requirements/T-562.md) | t3-iter-15 | T-562 · 输入框第一次粘贴没反应，要按第二次才进去 | 🔧 施工中（t3-iter-15）（2026-12-02 17:19 老大登记；同日已落自愈+取证，待真机确认） |
| [T-563](plans/t3-iter-15/requirements/T-563.md) | t3-iter-15 | T-563 微信扫码绑定的二维码内容错了：扫出来是一串码 ID，不跳转绑定页 | （没写状态行） |
| [T-564](plans/t3-iter-15/requirements/T-564.md) | t3-iter-15 | T-564 · resolve_node() 第 4 顺位静默吃系统 PATH，与「不依赖操作系统 path」冲突 | 🔧 判据 3 / 4 已落（可观测性）；删兜底未动（方向类，等老大点头）（2026-12-04 施工） |
| [T-565](plans/t3-iter-15/requirements/T-565.md) | t3-iter-15 | T-565 · agent 用 shell 命令读文件/搜文档，输出失真后反复重试，能绕成死循环 | 🔧 已施工（t3-iter-15，2026-12-03 10:0x）（2026-12-03 09:34 老大点名要求「当成一个 bug … |
| [T-566](plans/t3-iter-15/requirements/T-566.md) | t3-iter-15 | T-566 · 纯文本流式输出时聊天窗也抖（无组件展开/收起，与历史抖动不同一机制） | 🔧 已施工（2026-12-03 10:5x~11:1x，提交 eaee18b），待真机两档人眼验收 —— 方案 A 主体已落：跟跟随逻… |
| [T-567](plans/t3-iter-15/requirements/T-567.md) | t3-iter-15 | T-567 · C# 终端（ConPTY 后端）不认「设置里选的 pwsh」，仍起 PowerShell 5.1 | 🔧 已施工（2026-12-03 11:2x 起，12:0x 补齐断言与门禁），待真机复验 |
| [T-568](plans/t3-iter-15/requirements/T-568.md) | t3-iter-15 | T-568 · C# 终端的 terminal/start 不复用会话：同一条命令连发两次就多开两个 tab | 🔧 已施工，断言已过（97/97），待真机复验 |
| [T-569](plans/t3-iter-15/requirements/T-569.md) | t3-iter-15 | T-569 · agent 的 Terminal 工具没有「枚举」能力：拿不到自己看不见的 tab，也就停不掉它 | 🔧 已施工，三层编译过 + 143 条断言，待真机复验 |
| [T-575](plans/t3-iter-15/requirements/T-575.md) | t3-iter-15 | T-575 终端会话中途 not found + worker 17:41 前后重启 | 🔧 取证已落（2026-12-04），待下一次现场出现时定案 |

## 二、按迭代

| 迭代 | 状态 | 需求数 | 已完成 | 待验收 | 未开工 | 需确认 |
|---|---|---|---|---|---|---|
| t3-iter-1 | 已收口 | 43 | 35 | 0 | 0 | 8 |
| t3-iter-3 | 已收口 | 119 | 67 | 2 | 6 | 44 |
| t3-iter-4 | 已收口 | 4 | 4 | 0 | 0 | 0 |
| t3-iter-5 | 已收口 | 2 | 1 | 0 | 1 | 0 |
| t3-iter-6 | 已收口 | 37 | 28 | 5 | 1 | 3 |
| t3-iter-7 | **进行中** | 30 | 30 | 0 | 0 | 0 |
| t3-iter-8 | 已收口 | 54 | 22 | 5 | 5 | 22 |
| t3-iter-9 | 已收口 | 28 | 25 | 0 | 0 | 3 |
| t3-iter-10 | **进行中** | 36 | 16 | 18 | 1 | 1 |
| t3-iter-11 | **进行中** | 34 | 24 | 6 | 3 | 1 |
| t3-iter-12 | 已收口 | 10 | 7 | 0 | 1 | 2 |
| t3-iter-13 | 已收口 | 12 | 10 | 0 | 1 | 1 |
| t3-iter-14 | 已收口 | 16 | 8 | 1 | 2 | 5 |
| t3-iter-15 | **进行中** | 22 | 6 | 4 | 2 | 10 |

## 三、已收口迭代里的状态不明单

> 118 份。这些迭代已经出包收尾，但单据里要么没写状态行、要么写得不带🔍关键词。
> **大部分应当已完成**（随迭代一起交付） —— 列在这里是为了不让它们静默消失；
> 真要追某一条时再点开看正文，不要把这张表当成欠账清单。

<details><summary>t3-iter-1（8）</summary>

| 单号 | 标题 |
|---|---|
| [T-140](plans/t3-iter-1/requirements/T-140.md) | T-140 —— Tauri 壳打包链路从零打通（首次产出可安装包） |
| [T-150](plans/t3-iter-1/requirements/T-150-sidecar-plan.md) | T-150 渠道 sidecar 实施方案（已落地） |
| [T-150](plans/t3-iter-1/requirements/T-150.md) | T-150 渠道运行时缺失：飞书/微信在 Tauri 壳里整条链路不通 |
| [T-152](plans/t3-iter-1/requirements/T-152.md) | T-152 三个独立窗口未迁移：launcher / file-search / clipboard |
| [T-153](plans/t3-iter-1/requirements/T-153.md) | T-153 渠道面板整块打不开：plugin:* 13 条通道壳侧零实现 |
| [T-164](plans/t3-iter-1/requirements/T-164.md) | 装机版首次完整验证：安装包产出 + 能起、能渲染、IPC 通 |
| [T-165](plans/t3-iter-1/requirements/T-165.md) | 打包版功能链路断开：数据目录隔离在 prod 分支有洞，T-044 守卫比错对象 |
| [T-166](plans/t3-iter-1/requirements/T-166.md) | 装机版首次真装：e_sqlite3.dll 从来没进过安装包 |

</details>

<details><summary>t3-iter-3（52）</summary>

| 单号 | 标题 |
|---|---|
| [T-040](plans/t3-iter-3/requirements/T-040.md) | T-040 会话驻留淘汰 |
| [T-160](plans/t3-iter-3/requirements/T-160.md) | 反向链路 14 条渠道工具：agent 的多媒体 / @提及 / 加急 / 多维表格通了 |
| [T-161](plans/t3-iter-3/requirements/T-161.md) | 反向路由：cron:* 4 条接上，顺带把度量工具从「洗白缺口」修回来 |
| [T-162](plans/t3-iter-3/requirements/T-162.md) | 反向 image:generate：agent 的生图工具此前是死的 |
| [T-195](plans/t3-iter-3/requirements/T-195.md) | T-195 渠道出站媒体统一入口（同步主仓 S-352 三刀） |
| [T-204](plans/t3-iter-3/requirements/T-204.md) | T-204 文件搜索换开源内核（长期观察，暂不动手） |
| [T-205](plans/t3-iter-3/requirements/T-205.md) | T-205 抖音作为教程内容数据源（长期观察，暂不动手） |
| [T-214](plans/t3-iter-3/requirements/T-214.md) | T-214 代码图谱：本仓不接引擎，只留「等主仓出 extension.json」的口子 |
| [T-226](plans/t3-iter-3/requirements/T-226.md) | T-226 commands:load 整链缺失：斜杠命令打不开，且静默失败 |
| [T-227](plans/t3-iter-3/requirements/T-227.md) | T-227 61 条零调用方死通道：登记了、三端没实现、界面也不调 |
| [T-230](plans/t3-iter-3/requirements/T-230.md) | T-230：process:* 系列在主仓同样无实现（口径校正） |
| [T-231](plans/t3-iter-3/requirements/T-231.md) | T-231 mcp-servers.json 空壳记录永远删不掉 + 探针把脏数据判成通过 |
| [T-232](plans/t3-iter-3/requirements/T-232.md) | T-232 MCP 运行时层端到端验证通过（上一轮标记为「无法验证」） |
| [T-233](plans/t3-iter-3/requirements/T-233.md) | T-233 「未登记 channel」日志刷屏：真缺口只有 6 条 |
| [T-234](plans/t3-iter-3/requirements/T-234.md) | T-234 内存保留轮数：首屏写死 5 轮 + messageCount 被改写 |
| [T-235](plans/t3-iter-3/requirements/T-235.md) | T-235 右侧回合栏（rail）把整个会话的轮次都画上去了 |
| [T-236](plans/t3-iter-3/requirements/T-236.md) | T-236 主仓对账量具：93 条缺口里，主仓真注册的只有 9 条 |
| [T-239](plans/t3-iter-3/requirements/T-239.md) | T-239 WebView2 的 COM / CDP 直调层（追溯登记） |
| [T-240](plans/t3-iter-3/requirements/T-240.md) | T-240 本地打包卡在 updater 私钥口令：--bundle 会停住等交互输入 |
| [T-241](plans/t3-iter-3/requirements/T-241.md) | T-241 渠道运行时去 Node 化调研：Rust / C# / 第三方 agent 参考实现 |
| [T-242](plans/t3-iter-3/requirements/T-242.md) | T-242 内置浏览器「清除 Cookie」按钮点了只弹失败 toast：browser:clear-cookies … |
| [T-245](plans/t3-iter-3/requirements/T-245.md) | T-245 pane:eval-async 每次导航后第一次必超时：agent 的内置浏览器工具链在「打开网页 → 第… |
| [T-246](plans/t3-iter-3/requirements/T-246.md) | T-246 子 WebView 关闭后渲染进程滞留 2~3 分钟、且留 62 MB 残差（待受控验证） |
| [T-247](plans/t3-iter-3/requirements/T-247.md) | T-247 【P0】dev 壳堆损坏退出（0xc0000374 STATUS_HEAP_CORRUPTION） |
| [T-249](plans/t3-iter-3/requirements/T-249.md) | T-249 子 WebView 另起一套 WebView2 环境：每个首个 pane 白烧 300 MB |
| [T-260](plans/t3-iter-3/requirements/T-260.md) | T-260 自动挑选服务商 / 模型必须「已启用」（同步主仓 S-359） |
| [T-261](plans/t3-iter-3/requirements/T-261.md) | T-261 出站媒体读源加固 + 凭据路径黑名单（同步主仓 S-355 D-6 / D-7） |
| [T-262](plans/t3-iter-3/requirements/T-262.md) | T-262 【P0】壳崩溃零取证 —— 没有 dump、没有日志、没有事件 |
| [T-263](plans/t3-iter-3/requirements/T-263.md) | T-263 【P0】内置浏览器工具 10 项缺陷 —— 从截图断裂到回执自相矛盾 |
| [T-264](plans/t3-iter-3/requirements/T-264.md) | T-264 【P0】崩溃前最后一步取证 —— 抓住「死在哪条 channel」 |
| [T-265](plans/t3-iter-3/requirements/T-265.md) | T-265 浏览器工具回执 6 项缺陷（dev 实测回归） |
| [T-266](plans/t3-iter-3/requirements/T-266.md) | T-266 剪贴板轮询把 Ctrl+V 吃掉（首次粘贴静默失效） |
| [T-267](plans/t3-iter-3/requirements/T-267.md) | T-267 编译不许杀进程 —— 把「不许杀 dev 实例」变成机器判据 |
| [T-268](plans/t3-iter-3/requirements/T-268.md) | T-268 内置浏览器全线挂死：wv.url() 跨线程 COM 死等 |
| [T-269](plans/t3-iter-3/requirements/T-269.md) | T-269 输入框粘贴两条：长文本粘不上 / 退格删不掉粘贴块 |
| [T-270](plans/t3-iter-3/requirements/T-270.md) | T-270 浏览器身份撕裂收尾 + 冷启动截图 / Scroll / SetDevice 四处 |
| [T-271](plans/t3-iter-3/requirements/T-271.md) | T-271 跨进程回来后首次 Ctrl+V 无反应 |
| [T-272](plans/t3-iter-3/requirements/T-272.md) | T-272 移动态发空值 UA-CH 头（不发才是真 Safari） |
| [T-273](plans/t3-iter-3/requirements/T-273.md) | T-273 SetDevice 尺寸三口径 + 截图回执像素 |
| [T-274](plans/t3-iter-3/requirements/T-274-A-capture-self.md) | T-274-A CaptureAppWindow 根因已定位：Tauri is_webview_window() 语义坑 |
| [T-274](plans/t3-iter-3/requirements/T-274-B-tool-routing.md) | T-274-B 工具面「声明 ready → 实际没接」：静态对账清出 3 条真缺口 |
| [T-274](plans/t3-iter-3/requirements/T-274.md) | T-274 工具面盘点与 tauri 壳首次实测：80 能力 / 17 通 / 5 缺陷 |
| [T-275](plans/t3-iter-3/requirements/T-275.md) | T-275 Terminal 工具读回「同一行吐 N 遍」：根因是 fit 无条件发 resize |
| [T-276](plans/t3-iter-3/requirements/T-276.md) | T-276 内置浏览器「挂不上」：ensureAttachedWebview 仍在用 T-269 明令禁止的 back… |
| [T-277](plans/t3-iter-3/requirements/T-277.md) | T-277 浏览器工具吃满 30 秒：pane 的创建被「可见性」门住了 |
| [T-278](plans/t3-iter-3/requirements/T-278.md) | T-278 pane:state 的 url 对 data: 页面返回空串 |
| [T-279](plans/t3-iter-3/requirements/T-279.md) | T-279 长跑进程会让 pane:create 永久挂起（建窗通道彻底死掉） |
| [T-280](plans/t3-iter-3/requirements/T-280.md) | T-280 浏览器工具探针的四条判据全是假 PASS（从写出来那天起没验证过任何东西） |
| [T-281](plans/t3-iter-3/requirements/T-281.md) | T-281 BrowserScroll 在隐藏 webview 里必挂 10 秒（requestAnimationFr… |
| [T-282](plans/t3-iter-3/requirements/T-282.md) | T-282 打包版首次端到端验收：release 包能起来，sidecar 独立跑通 |
| [T-283](plans/t3-iter-3/requirements/T-283.md) | T-283 发布目录定为项目根 release/：中间物归 target，成品归 release |
| [T-284](plans/t3-iter-3/requirements/T-284.md) | T-284 执行中弹 cmd 黑窗，里面全是 worker 日志 |

</details>

<details><summary>t3-iter-5（1）</summary>

| 单号 | 标题 |
|---|---|
| [T-297](plans/t3-iter-5/requirements/T-297.md) | T-297 工具插件运行时体系：用户自己装 dsh 插件，免发版、免重启 |

</details>

<details><summary>t3-iter-6（9）</summary>

| 单号 | 标题 |
|---|---|
| [T-302](plans/t3-iter-6/requirements/T-302.md) | T-302 SSH 执行把本地 workingFolder 当成远端目录，远端命令整条失败 |
| [T-303](plans/t3-iter-6/requirements/T-303.md) | T-303 SSH 执行从不发 ssh:exec-output，常驻终端看不到任何执行过程 |
| [T-305](plans/t3-iter-6/requirements/T-305.md) | T-305 核心文件工具没有「版本」概念：Edit 改到的可能不是你读到的那份，Write 的「必须先 Read」是一… |
| [T-306](plans/t3-iter-6/requirements/T-306.md) | T-306 换壳后遗留的渲染层工具定义：29 个工具注册了却没人读，description 和 inputSchema… |
| [T-308](plans/t3-iter-6/requirements/T-308.md) | T-308 Alt+Space 唤起不了快捷启动：RegisterHotKey 的层级低于系统菜单，按键被 SC_KE… |
| [T-315](plans/t3-iter-6/requirements/T-315.md) | T-315 安装器三页完全自绘：移植 dsh-harness 的 NsDialogs + GDI+ 方案 |
| [T-326](plans/t3-iter-6/requirements/T-326.md) | T-326 安装器窗口仍有 1px 边框：DWM 边框色压在页面白底上 |
| [T-330](plans/t3-iter-6/requirements/T-330.md) | T-330 设置页录不进 Alt+Space：T-308 只改了全局钩子，没改渲染层的快捷键录入 |
| [T-334](plans/t3-iter-6/requirements/T-334.md) | T-334 Edit 工具：CRLF 匹配失败，且没有按行号的改法 |

</details>

<details><summary>t3-iter-8（32）</summary>

| 单号 | 标题 |
|---|---|
| [T-370](plans/t3-iter-8/requirements/T-370.md) | T-370 · dsh 插件市场接入：能翻、能搜、能一键装，装完立即可用 |
| [T-371](plans/t3-iter-8/requirements/T-371.md) | T-371 · 左侧栏「插件」入口 + 插件中心弹窗（已安装 / DSH 市场） |
| [T-372](plans/t3-iter-8/requirements/T-372.md) | T-372 · 安装器偶尔出现灰色粗框（直角系统边框） |
| [T-373](plans/t3-iter-8/requirements/T-373.md) | T-373 · 全局快捷键注册失败要能被看见（Alt+Space 在他人机器上弹系统菜单） |
| [T-376](plans/t3-iter-8/requirements/T-376.md) | T-376 · 紧凑档下工具跑完收起时聊天窗抖动（极简档不复现） |
| [T-377](plans/t3-iter-8/requirements/T-377.md) | T-377 · 安装器「结束运行中实例」漏掉 sidecar\node.exe，导致二次弹框 / 占用重试 |
| [T-380](plans/t3-iter-8/requirements/T-380.md) | T-380 · 空闲回收把「挂着终端的 sidecar」也回收掉，pty / SSH / MCP 全被陪葬 |
| [T-381](plans/t3-iter-8/requirements/T-381.md) | T-381 · 设置里的「日志等级」是装饰品：log:write / log:read 在壳侧是空壳，渲染层日志一条都… |
| [T-382](plans/t3-iter-8/requirements/T-382.md) | T-382 · 插件市场把 ui 类一律标「仅 dsh 可运行」并禁用安装 —— 与「吃下 dsh 全部插件」的目标相反 |
| [T-383](plans/t3-iter-8/requirements/T-383.md) | T-383 · 主题运行时：token 注册表 + 逐 token override 层 + 单点 presenter |
| [T-384](plans/t3-iter-8/requirements/T-384.md) | T-384 · 插件样式注入 styles.insert(css)：随卸载、随崩溃自动撤 |
| [T-385](plans/t3-iter-8/requirements/T-385.md) | T-385 · 浏览器半运行器：求值 + guard 白名单 + 缺服务改「挂起」 |
| [T-388](plans/t3-iter-8/requirements/T-388.md) | T-388 · 浏览器半装载入口：谁把扩展的 client 半交给 loadClientPlugin |
| [T-389](plans/t3-iter-8/requirements/T-389.md) | T-389 · 插件安装流水线：点「安装」直接跑，出进度条 |
| [T-390](plans/t3-iter-8/requirements/T-390.md) | T-390 · 客户端契约：模块加载器 + 平台单例 + 座位名照抄 dsh |
| [T-391](plans/t3-iter-8/requirements/T-391.md) | T-391 · 装上 dsh 的市场插件本体，让它自己画市场 |
| [T-392](plans/t3-iter-8/requirements/T-392.md) | T-392 · 宿主对插件承诺的那套 API（/api/agent-plugins/*） |
| [T-393](plans/t3-iter-8/requirements/T-393.md) | T-393 · dsh 插件的「能跑 / 不能跑」分类与验收口径（成对插件卡在 host 半） |
| [T-394](plans/t3-iter-8/requirements/T-394.md) | T-394 · 把「成对插件」跑通的第一刀：座位 + remote.$mount + 第一个真实宿主能力 |
| [T-397](plans/t3-iter-8/requirements/T-397.md) | T-397 · 工具层拦住「自杀命令」+ 工具调用审计（第三次同类事故，2026-11-18 22:02） |
| [T-398](plans/t3-iter-8/requirements/T-398.md) | T-398 · / 与 @ 的候选弹层：把已注册的补全源真正弹出来 |
| [T-399](plans/t3-iter-8/requirements/T-399.md) | T-399 · 启动片头晚于主页：底下一层「门帘」把先后顺序摆正 |
| [T-400](plans/t3-iter-8/requirements/T-400.md) | T-400 插件设置行在「中间宽度」被压塌成竖排（550C 那一行） |
| [T-401](plans/t3-iter-8/requirements/T-401.md) | T-401 右侧锚点导航不认识插件插进来的设置段落 |
| [T-402](plans/t3-iter-8/requirements/T-402.md) | T-402 免费对话应该开独立窗口，不是把主界面顶掉 |
| [T-403](plans/t3-iter-8/requirements/T-403.md) | T-403 设置页里插件画的内容也进卡片，卡片宽度由宿主定 |
| [T-407](plans/t3-iter-8/requirements/T-407.md) | T-407 插件 host 半最小运行器：让插件自己声明的 HTTP 路由真有人答 |
| [T-408](plans/t3-iter-8/requirements/T-408.md) | T-408 workbuddy 签到：判据从「今天尝试过」改成「今天签成功过」 |
| [T-409](plans/t3-iter-8/requirements/T-409.md) | T-409 三处全局快捷键的默认值统一成 Alt+Space / Alt+V / Alt+B |
| [T-411](plans/t3-iter-8/requirements/T-411.md) | T-411 常驻终端：上下键翻历史之后，输入像丢了焦点 —— 删不掉、改不了 |
| [T-412](plans/t3-iter-8/requirements/T-412.md) | T-412 dsh 平台包供给：让市场插件的 peer 依赖有处可解析 |
| [T-413](plans/t3-iter-8/requirements/T-413.md) | T-413 dsh 服务供给：skills / commands 与 cordis 单实例 |

</details>

<details><summary>t3-iter-9（3）</summary>

| 单号 | 标题 |
|---|---|
| [T-425](plans/t3-iter-9/requirements/T-425.md) | T-425 客户端插件下发与执行：/api/client-plugins/* + __DSH_BOOT__ 对接现有 … |
| [T-426](plans/t3-iter-9/requirements/T-426.md) | T-426 第三方壳契约：desktopProfiles + desktopPnpm，把市场的安装按钮接到我们的流水线 |
| [T-443](plans/t3-iter-9/requirements/T-443.md) | T-443 · 左侧「插件」改名 DSH 市场，弹窗只留市场整篇，已安装页退役归设置页 |

</details>

<details><summary>t3-iter-12（3）</summary>

| 单号 | 标题 |
|---|---|
| [T-522](plans/t3-iter-12/requirements/T-522.md) | T-522 · 内存：可复现的测量口径 + 首轮归因（承接 T-521） |
| [T-523](plans/t3-iter-12/requirements/T-523.md) | T-523 · 内存可动项清算：钱到底花在哪、哪几块真能省 |
| [T-527](plans/t3-iter-12/requirements/T-527.md) | T-527 · Shell 设置入口统一 + PowerShell 7 运行时（照 Node 运行时那套托管官方 zi… |

</details>

<details><summary>t3-iter-13（2）</summary>

| 单号 | 标题 |
|---|---|
| [T-539](plans/t3-iter-13/requirements/T-539.md) | T-539 · 常驻终端要不要从 node-pty（sidecar）迁到 C# 原生 PTY |
| [T-540](plans/t3-iter-13/requirements/T-540.md) | T-540 · Octopus 其它模块的可复用盘点（Git worktree 优先） |

</details>

<details><summary>t3-iter-14（8）</summary>

| 单号 | 标题 |
|---|---|
| [T-544](plans/t3-iter-14/requirements/T-544.md) | T-544 · 选了 pwsh 只对 Agent 生效：常驻终端仍起 Windows PowerShell 5.1 |
| [T-546](plans/t3-iter-14/requirements/T-546.md) | T-546 · 干净机器装出来的 dsh 平台包是 0.1.7-rc.2，不是 0.2.2-rc.5 |
| [T-548](plans/t3-iter-14/requirements/T-548.md) | T-548 · 移除左侧面板「扩展」分组下的「绘图」 |
| [T-549](plans/t3-iter-14/requirements/T-549.md) | T-549 · 全局快捷键首次很慢，要按几次窗口才出来 |
| [T-550](plans/t3-iter-14/requirements/T-550.md) | T-550 · 插件市场的「安装 Node」按钮：点了转一下又变回「安装」 |
| [T-551](plans/t3-iter-14/requirements/T-551.md) | T-551 · 新机器上市场装完后一直「加载中」不退出，日志里插件出口全是 404 |
| [T-552](plans/t3-iter-14/requirements/T-552.md) | T-552 · 「仅错误」日志级别下，sidecar 转发的插件出口 404 仍然成片落盘（INFO） |
| [T-559](plans/t3-iter-14/requirements/T-559.md) | T-559 · 插件市场首次打开「加载中」好几分钟，随后自己好了（根因：市场拉远端目录单次 267 秒） |

</details>


## 四、字段口径

| 字段 | 从哪来 |
|---|---|
| 单号 | 需求单文件名（`T-NNN`）。带后缀的（如 `T-150-sidecar-plan`）算同一号的分册 |
| 标题 | 单据第一行 `# ` 之后 |
| 状态 | 单据前 12 行里第一条 `状态：`；没找到则看「登记：」同行有没有状态标；再看标题括号 |
| 迭代是否收口 | 该轮 `plan.md` 前 8 行状态行 |
| 归类 | 先看有没有「待…」⇒ 待验收；再看 `已登记/📋/未开工` ⇒ 未开工；最后才看 `✅/已实施/已完成` ⇒ 已完成；都没命中 ⇒ 需人工确认 |

> 归类顺序为什么这样：「✅ 已实施…待真机验收」事实上还挂着一件事，
> 归成「已完成」等于把这份欠账从总览里抹掉了。
