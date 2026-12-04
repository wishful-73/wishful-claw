# t3-iter-15：常驻终端双轨（C# 后端并存，旧的一行不删）

- 状态：**✅ 已收尾**（2026-12-02 开，2026-12-04 收尾）
- 版本：`2.0.13`（安装包 `WishfulWork-2.0.13-x64-setup.exe`，15.99 MiB）
- Tag：`work-terminal-dual-track-20261204`（**待老大发话再打**，D-007）
- 分支：**`dev/t3-iter-15`**（从 `main` 的 `1366284` 附近的上一轮 merge 切出）
- Plan: [`docs/plans/t3-iter-15/plan.md`](../plans/t3-iter-15/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-15/changelog.md)
- 需求编号：**T-547 起**（本轮落到 T-583，收尾核账补登 T-584 / T-585 / T-586）
- 迭代定位：**同一个终端，两条后端并存** —— 旧的 node-pty 一行不删、默认仍是它；
  C#（MiniPty / in-box ConPTY）作为第二条后端，确认可用后再谈弃旧。

## 为什么开这个迭代

上一轮（t3-iter-14）收尾出 2.0.12 后，账上还压着两件不同性质的东西：一条是 **T-547 的 P0**
（`installer.nsi` 里 51 条 `File /a`、54 行写死构建机绝对路径，换目录/换人/CI 就崩，最坏把旧文件打进包），
另一条是 **T-539 的方向类探讨**（终端要不要脱离 sidecar 生死）。

老大 2026-12-02 16:58 拍板：「常驻终端 我希望先两个都在 确定可用以后再抛弃以前的」——
这一句把 T-539 的三问一起答了：**走，但不一刀切，先双轨**。本轮目标因此定为 T-539 双轨；
T-547 作为唯一在伤害交付链的 P0 在 12-02 晚插队施工完毕。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-547](../plans/t3-iter-15/requirements/T-547.md) | `installer.nsi` 把构建机绝对路径提交进仓库 | ✅ **已结**：模板化 + 本次真 `--bundle` 跨实现对账「52 条 `File` 与 tauri 渲染结果一致」 |
| [T-539](../plans/t3-iter-13/requirements/T-539.md) | 常驻终端要不要从 node-pty 迁 C# 原生 PTY | ✅ 刀 0–4 全部落地，双轨可切；**刀 5 判据「观测不了」→ 移交**（见下） |
| [T-560]（../requirements/T-560.md） | 安装器首屏外面那圈灰色边框 | ⏸ 本迭代不结，**入公共池**（2026-12-04 老大补线索：灰框是**失焦后**才出现 —— 本机可复现，推翻「需新机器」；判据与本机验法见单据 §八） |
| [T-561](../plans/t3-iter-15/requirements/T-561.md) | 干净机探针把真实机器的注册表/快捷方式改坏了 | ✅ 探针能自己收拾现场（快照/还原/比对），agent 自验通过 |
| [T-562](../plans/t3-iter-15/requirements/T-562.md) | 输入框第一次粘贴没反应 | ✅ agent 自判：真实点击复测 `hits=1`，12-04 未复现 |
| [T-563](../plans/t3-iter-15/requirements/T-563.md) | 微信扫码出来一串码 ID，不跳绑定页 | ✅ 真响应 → 抽真代码画码 → jsQR 解回落地页；老大 09:41「已经扇码确认过了」 |
| [T-565](../plans/t3-iter-15/requirements/T-565.md) | agent 用 shell 读文件/搜文档，反复重试绕成死循环 | ✅ 老大 14:05「565 过了」（`ShellFileReadGuard` + 45 条用例） |
| [T-566](../plans/t3-iter-15/requirements/T-566.md) | 纯文本流输出时聊天窗也抖（无组件展开/收起） | ✅ 老大 13:36 收。删水位线/回收/探针（净减约 950 行），新建 `scroll-follow.ts` |
| [T-567](../plans/t3-iter-15/requirements/T-567.md) | C# 终端不认设置的 pwsh，仍起 5.1 | ✅ 老大 13:58 验收（补位点前置到 `TerminalManager.Create`） |
| [T-568](../plans/t3-iter-15/requirements/T-568.md) | `terminal/start` 不复用会话，同命令多开两个 tab | ✅ 口径反转后作废：不带 id 就新建 = 定案行为（T-573 刀 6） |
| [T-569](../plans/t3-iter-15/requirements/T-569.md) | agent 的 `Terminal` 工具不能枚举，看不见的 tab 停不掉 | ✅ agent 自判（143 断言 + 真机 `list` 枚举到自己开的两个 tab） |
| [T-570](../plans/t3-iter-15/requirements/T-570.md) | `list` 通了，但复用回执与 `list` 会话过滤各留一个洞 | ✅ agent 自判（170 断言）；复验拓出的「长静默误判已结束」移交 T-584 |
| [T-571](../plans/t3-iter-15/requirements/T-571.md) | 终端输出不再事后剥锚点：显示与数据分家 | ✅ 写入时登记（`TerminalScaffoldRegistry`），181 断言 |
| [T-573](../plans/t3-iter-15/requirements/T-573.md) | 给 agent 的数据与给用户渲染的终端必须是两份 | ✅ 老大 13:58 验收（刀 5 不塞锚点、刀 6 复用由参数决定） |
| [T-574](../plans/t3-iter-15/requirements/T-574.md) | 同 title 的两个 tab 无法区分 | ✅ 撞名自动加 `(2)`，按 `sessionId` 作用域，13 + 13 断言 |
| [T-575](../plans/t3-iter-15/requirements/T-575.md) | 终端会话中途 not found + worker 重启 | ⏸ 本迭代不结：取证已落，等现场复发 |
| [T-576](../plans/t3-iter-15/requirements/T-576.md) | 免费对话窗顶部不要图标与标题 | ✅ 老大 13:58 验收（改成无边框 + 站点条兼拖动） |
| [T-577](../plans/t3-iter-15/requirements/T-577.md) | 右侧文件树搜索只搜得到浅层 | ✅ 根因是 `limit` 数的是访问条目而不是命中；agent 面板层实测命中 4 级深处 |
| [T-578](../plans/t3-iter-15/requirements/T-578.md) | 内置浏览器「前往」「刷新」点了没反应 | ✅ 老大 13:58 验收（`pane:reload-ignoring-cache` + shim） |
| [T-581](../plans/t3-iter-15/requirements/T-581.md) | 需求没有统一登记入口，走了 14 个迭代目录 | ✅ `scripts/requirements-index.mjs` + `docs/REQUIREMENTS.md` + 公共池 |
| [T-583](../plans/t3-iter-15/requirements/T-583.md) | 内容暴涨后失去贴底跟随（T-566 的衍生缺陷） | ✅ 预留高度 240px（流式期留白 / 结束归零），与 T-566 一并收 |
| [T-584](../requirements/T-584.md) | 长静默被误判「命令已结束」，同一条命令被敲两遍 | 📋 入公共池（本迭代只登记） |
| [T-585](../requirements/T-585.md) | 终端复用回执的 `note` 说「命令已在跑」而其实还在跑 | 📋 入公共池 |
| [T-586](../requirements/T-586.md) | **dev 构建根本不读「日志等级」设置** | 📋 入公共池（收尾核账拓出，见下） |

## 收尾时确认的两件事

1. **刀 5 的判据「观测不了」**（老大 14:09）。T-539 的刀 0–4 是代码，刀 5 是验收 ——
   而「两条后端的 tab 都看得见、不串号」缺一个**不靠肉眼**的读法。移交下一轮，先补读法再谈验收。
   教训：判据要落在病灶（记忆 #61），也要落在**能被命令读出来**的地方。
2. **dev 下「仅错误」永远不生效**（收尾核账拓出 T-586）。`log/level.rs:151` 的
   `apply_level_for_build` 在 dev 构建里无条件 `set_min_level("debug")`，设置页的值只在打包版采纳。
   所以老大 12-03 / 12-04 两次「日志还是 info 一大堆」，**验的是一个 dev 里不可能生效的设置**。
   拆单进池，三个方案（A / B / C）待拍。

## 门禁（收尾实测 2026-12-04 14:1x）

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **132/132**，208.5 s |
| `npm test -- --csharp-only` | **48/48** |
| `node scripts/check-version.mjs` | 五处一致 **2.0.13** |
| `node scripts/check-nsis-template.mjs` | 68 符号 / 52 条 `File` 与 tauri 渲染一致 |
| `npm run build:tauri:bundle` | ✅ `WishfulWork-2.0.13-x64-setup.exe` 15.99 MiB |

## 收尾动作（2026-12-04 14:5x）

- 出包：`release/WishfulWork-2.0.13-x64-setup.exe` **15.99 MiB**（15,837,184 B 壳本体 + 全量资源归集，`release/` 只留当前版本）。
- 台账回填：`platform-ledger/detail/03`（双轨 + 探针硬数字）、`detail/11`（T-547 对账）、`manual-verification/windows.md`（T-539 刀 5 / T-562 / T-576 / T-578 / T-560）。
- Git：`main` ← `--no-ff` 合并 = `ae077f3`；tag **`v2.0.13`** 已推（旧名 `work-terminal-dual-track-20261204` 指向同一提交，保留不删）；
  `dev/t3-iter-15` 本地已删（远端本来就没推过）。推送**直连成功**（7.8 s），未用代理。
- 需求总览 `docs/REQUIREMENTS.md` 重生成：**452 份需求单**（已结 288 / 待验收 0 / 未开工 21 / 公共池 7）。

## 交接下一轮

- **T-560**（安装器失活态灰边）：2026-12-04 老大补了新线索 —— **失焦后才出现**，本机可复现，已入公共池，验法在单据 §八；
- 承接 12 条里 9 条未闭环（T-545 / T-548 / T-551 / T-552 / T-554 / T-555 / T-557 / T-558 / T-559），
  逐条看 `plan.md` §2.2 的「收尾结论」列，别重新考古；
- 公共池 7 条：T-564 / T-579 / T-580 / T-582 / T-584 / T-585 / T-586，其中 **T-564 + T-580 合并施工**（node / pwsh 检索）、
  **T-586 要先拍 A/B/C**。
