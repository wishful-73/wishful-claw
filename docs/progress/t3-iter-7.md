# t3-iter-7：清欠与真机验收

- 状态：**🔧 进行中**（2026-11-16 开）
- 版本：**2.0.2**（待收尾时递增，当前为 2.0.1）
- 分支：**`dev/t3-iter-7`**（从 `main` 的 `d4328b7` 切出 = t3-iter-6 收尾 merge）
- Plan: [`docs/plans/t3-iter-7/plan.md`](../plans/t3-iter-7/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-7/changelog.md)
- 需求编号：**T-336 起**
- 迭代定位：**不接新功能，只收欠账。**

## 为什么开这个迭代

t3-iter-6 在 2026-11-16 收尾出包（2.0.1），但它留给这一轮的不是「新功能」，而是两类欠账：

1. **八条「代码已改、只差真人按键」**。它们的共同点是自动化证明不了 —— 安装器界面、浮层圆角、快捷键、僵尸终端 —— 只能靠人手点。
2. **一条时灵时不灵的终端缺陷**。常驻终端二次 `start` 会漏出 `__WC_DONE_<token>__` 与 `$>` 残渣，与时序相关。

## 接手清单（单留在 t3-iter-6 目录，不搬）

| 编号 | 一句话 | 卡在哪 |
|---|---|---|
| [T-301](../plans/t3-iter-6/requirements/T-301.md) | 安装流程按「首装 / 更新」分流 | ✅ 已验（2026-11-16 老大装机确认） |
| [T-323](../plans/t3-iter-6/requirements/T-323.md) | 安装器四项（收高度、去边框、品牌图、运行中直接停） | ✅ 已验（2026-11-16） |
| [T-325](../plans/t3-iter-6/requirements/T-325.md) | 安装器三页文案各不相同 | ✅ 已验（2026-11-16） |
| [T-328](../plans/t3-iter-6/requirements/T-328.md) | 标题栏：删最小化、安装中关闭要能真中止 | ✅ 已验（2026-11-16） |
| [T-307](../plans/t3-iter-6/requirements/T-307.md) | 浮层窗口圆角对不上 | ✅ 已验（2026-11-16） |
| [T-309](../plans/t3-iter-6/requirements/T-309.md) | 面板分割线命中区太小 | ✅ 已验（2026-11-16） |
| [T-330](../plans/t3-iter-6/requirements/T-330.md) | 设置页录不进 `Alt+Space` | 待真机验收：设置页只录入，不该唤出系统菜单 |
| [T-331](../plans/t3-iter-6/requirements/T-331.md) | 僵尸终端：旧 PTY 已死但面板仍 `running` | 待真机验收 |

## 本迭代新增

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-336](requirements/T-336.md) | 常驻终端二次 `start` 漏出 `__WC_DONE_<token>__` 与 `$>` 残渣 | 📝 待取证 |
| [T-337](requirements/T-337.md) | `--nsis-only` 只重封安装器却跳过前端与 cargo，会打出「新版本号 + 旧代码」的包 | ✅ 已修（A + C，反证通过） |

## 开工前的收尾动作（2026-11-16）

本轮开工先清掉 t3-iter-6 的收尾欠账，否则新分支无从切出：

| 项 | 做了什么 |
|---|---|
| 合并 | `dev/t3-iter-6` → `main`，`--no-ff`，commit `d4328b7` |
| Tag | `work-plugin-foundation-20261116`（指向 `d4328b7`） |
| 分支 | `dev/t3-iter-7` 从 `d4328b7` 切出 |
| 文档 | `docs/progress/t3-iter-6.md` 状态改「✅ 已完成，已合并 main」，补 Tag / Commit；PROGRESS.md 补 iter-6 收尾描述与 iter-7 新行 |

> 起因：`dev/t3-iter-7` 的 plan 与 changelog 在上一轮已写好，但**分支从未创建**，工作区停在 `dev/t3-iter-6`，且 iter-6 未合并 main、未打 tag、progress 仍写「进行中」。

## 待办

见 [`plan.md`](../plans/t3-iter-7/plan.md) §三 主线。
