# t3-iter-20：公共池 bug 清零（T-607 / T-609 / T-610 / T-611 / T-612 / T-613）

- 状态：**✅ 已收尾**（2026-12-08 17:3x 收，出包 **2.0.18**，Tag `v2.0.18`）
- 分支：`dev/t3-iter-20`（从 `main` @ `e332f5e` / v2.0.17 拆出）
- Plan: [`docs/plans/t3-iter-20/plan.md`](../plans/t3-iter-20/plan.md)
- 变更日志：[`docs/plans/t3-iter-20/changelog.md`](../plans/t3-iter-20/changelog.md)
- 需求编号：T-607 / T-609 / T-610 / T-611 / T-612 / T-613
- 迭代定位：**公共池开轮 7 条，bug 一条不剩**。三条 bug 开轮全收，一条体量极小的新需求（T-610）搭车；
  15:30 从 dev 实测里又冒三条 bug（T-611 / T-612 / T-613）补收，全部 bug 堆。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-607](../plans/t3-iter-20/requirements/T-607.md) | 终端 `read` 夹带上一条历史命令（PSReadLine 行内预测） | ✅ 已结（agent 探针，183 断言） |
| [T-609](../plans/t3-iter-20/requirements/T-609.md) | 右栏接壁纸透明（终端半不做） | ✅ 已结（12-08 17:2x 老大验过） |
| [T-610](../plans/t3-iter-20/requirements/T-610.md) | 文件树「显示隐藏文件」勾选全局持久 | ✅ 已结（12-08 17:2x 老大验过） |
| [T-611](../plans/t3-iter-20/requirements/T-611.md) | 极简档执行中，折叠块内容盒「贴着贴着就不贴底」 | ✅ 已结（12-08 17:2x 老大验过） |
| [T-612](../plans/t3-iter-20/requirements/T-612.md) | 右侧悬浮条（回合导航）顺序没跟时间走 | ✅ 已结（agent 纯函数验，17 断言） |
| [T-613](../plans/t3-iter-20/requirements/T-613.md) | `LatestSummary` 取「最新摘要卡」用 `sort_order` 优先 | ✅ 已结（C# 套件，12 断言） |

## 三轮才对的 T-609：alpha 是合成量

这一条改了三版，每一版都不是「没改」，而是**改在了不该改的量上**：

1. **第一版**：每个内层容器各挂 55% 的 `--card`。肉眼是「完全没透」—— 三层 55% 叠起来是 **91%**。
   修法：只让最外层刷底，内层挂 `right-panel-flat`（`background-color: transparent !important`）。
2. **第二版**：左栏 30%、右栏 55%，跨度太大，左右不呼应。老大 16:48 一句「左侧多少，右侧调一下」→ **40%**。
3. **第三版**：文件树自己刷 40%，与 aside 的 40% 又合成 **64%**。改成 `transparent` 后与左栏观感对齐。

结论写进了 CSS 注释与记忆：**透明度是合成量，不是每层标一遍的量**。
`test:right-panel-transparency` 29 条断言钉住了这些：右栏不许回到 55%、文件树必须 `transparent` 且不许 `color-mix`、
六个铺满型面板必须挂 `flat`、tab 条 / Git 页 / Git 侧栏必须挂 `flat`，以及**壁纸门关着时计算样式与改动前逐字节相同**。

## 同一根因的两处：T-612 / T-613

`messages.sort_order` 被当时间用，两处落地、不同源，所以分成两条单、两套断言：

| 层 | 位置 | 修法 |
|---|---|---|
| 渲染层 | `useMessageListData.ts` 比较器 | `createdAt` 优先，`sortOrder` 只做同毫秒 tie-break；fallback 从「时间戳 + 下标」换成 `messageIndex` |
| worker SQL | `DbMessageToolsQueries.cs` | `ORDER BY created_at DESC, sort_order DESC` |

两条都另加了入口防御排序（`buildAssistantRailLayout`）—— 数据源将来乱序也画不乱。

## T-611：判据错了，不是阈值调小了

旧判据是「距离底部 < 24px 就跟随」。内容长高时，scrollTop 不动、距离变大 ⇒ 判为「用户上滚」⇒ 让位。
所以现象是「跟一段就掉」，而不是「完全不跟」。新判据看**几何**：内容高度变了而 scrollTop 没变，那是长高，不是上滚。

抽了两个文件：`stick-to-bottom-decision.ts`（纯判据，可单测）+ `use-stick-to-bottom.ts`（`ResizeObserver` 盯**内容层**）。
三处接入：`execution-process-block` / `CappedMessageShell` / `ToolRunContentPanel`。
`test:stick-to-bottom` 20 断言；`test:collapsible-header-gap` 里 T-579 的旧断言**重定向到 hook** —— 判据搬家，不是放宽。

## T-607：从源头关预测，不在出口剪字符串

病根是 PSReadLine 的行内预测（`PredictionSource HistoryAndPlugin`）被画进了读缓冲。
修法（老大 15:05 拍板候选 A）：agent 起 shell 时带 `Set-PSReadLineOption -PredictionSource None`，
**只改 agent 起的 tab**，用户手开的一个字不动。

没有走「在 read 出口剪掉那段」—— 那违背 T-573「终端出口原样交出去」，且要写形态规则，总会漏。
落在 `PtyLaunchArgs.cs`（新）+ `PtyBackend.ResolveLaunchArgs`（注入）+ TS 轨 `owner` 透传（两条轨道同源）。
两条新闸 `LaunchArgsChecks` / `PredictionCarryOverChecks`，183 断言，反向验过。

## T-610：`migrate` 才是正题

`useState(false)` → `settings-store.fileTreeShowHidden`，四处一起改：接口 / 默认值 / `partialize` / `migrate`。
**缺 `migrate` 就会出现「老用户一升级，文件树突然冒出 `.git` / `.wishful-work`」**。
`test:file-tree-show-hidden` 12 断言，其中 3 条专钉「缺字段的老档案读出来是 false」。

## 门禁（收尾前最后一次实测）

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **142/142**（开轮 141；本轮新增 `test:file-tree-show-hidden` / `test:right-panel-transparency` / `test:rail-order` / `test:stick-to-bottom`） |
| `npm test`（含 C# 全量） | **191/191**（含新套件 `LatestSummaryOrder`） |
| `check-file-size` | 无标记 0 |
| 需求总览 | 482 份 / 已结 317 / **待验收 0** / 未开工 19 / 公共池 7 |

## 原则巡检（本轮开工 + 收尾复查）

- 开工按 `docs/principle-drift.md` §三 扫，**0 新增**。
- 收尾复查「有没有留下只有本机能用的兜底」：**没有**（T-609 的规则全挂在 `body[data-wc-wallpaper]` 门内；
  T-607 的启动参数由 `PtyLaunchArgs` 统一算，不读环境变量；T-611 的 hook 无平台分支）。

## 交接

- 六条全结清，无待老大验的。
- 池里剩下的四条**都没动**：T-575（欠现场）、T-593（需微信 / 飞书差分）、T-597（跨三层，单独一轮）、
  T-608（提示词口径，要人眼判「像不像小作文」）。
- **T-609 的教训值得记住**：三次都栽在「把 alpha 当成每层标一遍的量」。下次接类面板透明，
  第一件事是数层级、算合成值，而不是先挑一个百分比。
