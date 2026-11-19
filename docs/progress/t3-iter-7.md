# t3-iter-7：清欠与真机验收

- 状态：**✅ 已完成，已合并 main**（2026-11-16 开，2026-11-17 收尾）
- 版本：`2.0.2`
- Tag: `work-debt-clearance-20261117`
- Commit: 合并 `--no-ff`，见 tag
- 分支：**`dev/t3-iter-7`**（从 `main` 的 `d4328b7` 切出 = t3-iter-6 收尾 merge；已合并，可删）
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
| [T-330](../plans/t3-iter-6/requirements/T-330.md) | 设置页录不进 `Alt+Space` | ✅ 已验（2026-11-17 09:51 老大确认；真根因是 T-338） |
| [T-331](../plans/t3-iter-6/requirements/T-331.md) | 僵尸终端：旧 PTY 已死但面板仍 `running` | ✅ 已验（T-359 dev CDP 实测：终止点变红、toast 恒 0） |

## 本迭代新增

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-336](requirements/T-336.md) | 常驻终端二次 `start` 漏出 `__WC_DONE_<token>__` 与 `$>` 残渣 | ✅ 已修（真机 0/6 漏出） |
| [T-337](requirements/T-337.md) | `--nsis-only` 只重封安装器却跳过前端与 cargo，会打出「新版本号 + 旧代码」的包 | ✅ 已修（A + C，反证通过） |
| [T-338](requirements/T-338.md) | 设置页录 `Alt+Space` 只录到 `Space`（钩子报 `VK_LMENU`，我们只认 `VK_MENU`） | ✅ 已修（真机 09:49 日志实证） |
| [T-339](requirements/T-339.md) | 终端 tail 残留 `$>` / `$g>`：半截重绘把提示符插进命令头部 | ✅ 已修（五档列宽真机 0 残留，32 条） |
| [T-340](requirements/T-340.md) | 终端削掉用户输出的行尾空格 | ✅ 已修（真机三行空格全保留，37 条） |
| [T-341](requirements/T-341.md) | 编辑工具 miss 时只比首行，报错信息量为零 | ✅ 已修（151 条） |
| [T-342](requirements/T-342.md) | ProtocolLeak 套件在 Windows 检出下必红（CRLF） | ✅ 已修（`npm test` 127/127） |
| [T-343](requirements/T-343.md) | `reused` 只打日志、没进模型可见输出 | ✅ 已修（36 条） |
| [T-344](requirements/T-344.md) | `oldText` 只差行尾空白就整体 miss | ✅ 已修（167 条） |
| [T-345](requirements/T-345.md) | 回显带 `$> ` 残影时整个包装段漏给模型 | ✅ 已修（42 条） |
| [T-346](requirements/T-346.md) | 提示符行里留下假提示符 `>$>` | ✅ 已修（47 条） |
| [T-347](requirements/T-347.md) | 回执 `revision` 与落盘字节对不上（BOM / CAS 基准） | ✅ 已修（185 条） |
| [T-348](requirements/T-348.md) | Read 截断 / 越界 / 空文件一律不说实话 | ✅ 已修（196 条） |
| [T-349](requirements/T-349.md) | `edits[]` 与 `old_string` 并存时静默只认前者 | ✅ 已修（208 条） |
| [T-350](requirements/T-350.md) | Grep / Glob 参数边界（`limit=0` 回空、静默截断） | ✅ 已修（220 条） |
| [T-351](requirements/T-351.md) | `LS` 空目录回空串；截断文案与实际不符 | ✅ 已修（227 条） |
| [T-352](requirements/T-352.md) | 自限按字符、总闸按字节，中文密集匹配被砍 | ✅ 已修（231 条） |
| [T-353](requirements/T-353.md) | 记忆工具参数边界静默（`limit` / `priority` / `status`） | ✅ 已修（243 条） |
| [T-354](requirements/T-354.md) | `Bash` 的 `cwd` 不存在时静默换目录 | ✅ 已修（249 条） |
| [T-355](requirements/T-355.md) | T-344 行尾兜底遇 CRLF `oldText` 完全失效 | ✅ 已修（259 条） |
| [T-356](requirements/T-356.md) | workbuddy 自动签到随 Electron 连根拔除丢了执行者 | 🔧 已修复（Rust 壳内，11 条；真实签到待登录后观察） |
| [T-357](requirements/T-357.md) | 快速搜索每条应用都是首字母方块 | ✅ 已修（真机 10:05） |
| [T-358](requirements/T-358.md) | 搜不到 Windows 内置应用（便笺 / 计算器） | ✅ 已修（枚举 108 条，真机 10:10） |
| [T-359](requirements/T-359.md) | 终止的终端每进一次弹 toast | ✅ 已修（toast 恒 0，45 条） |
| [T-360](requirements/T-360.md) | 同一会话出两条同 id 的 tab | ✅ 已修（45 条） |
| [T-361](requirements/T-361.md) | 升级后免费对话要重新登录（UDF 换目录未搬登录态） | ✅ 已修（7 条 Rust 断言 + 真机） |
| [T-362](requirements/T-362.md) | 文件树点隐藏文件夹展不开 | ✅ 已实施（32 项断言，dev 实测 23→32 行） |
| [T-363](requirements/T-363.md) | 换壳原型 `experiments/` 与 Electron `out/` 退役 | ✅ 已完成（65 文件 + 1.6 MB，含 target 共腾 ~2.39 GB） |
| [T-364](requirements/T-364.md) | `src/tauri/target` 32.84 GB 只增不减 | ✅ 已实施（→ **6.89 GB**，门禁 86/86） |
| [T-365](requirements/T-365.md) | 终端回显清理的验收缺口（T-336 判据假通过 + T-346 只修一半） | ✅ 已实施（67 条，dev 渲染层实测两帧 `clean:true`） |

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

## 收尾记录（2026-11-17）

| 项 | 做了什么 |
|---|---|
| 版本 | `2.0.1` → **`2.0.2`**（源码四处同步；`dist-renderer` 由打包重建） |
| 台账 | **首次接线**：`docs/dev-workflow.md` 新增「台账（能力账 / 验收账）」节 + 阶段六挂钩；`AGENTS.md` 收尾主线加「回填两份台账」。验收账 22 条按「人眼 / agent 自验」重新分流：**人眼 16 条**，agent 自验 6 条（判据是「能不能不靠人」，不是「难不难」） |
| 门禁 | `npm run ci:checks` **86/86** |
| 打包 | `npm run build:tauri:bundle` → `release/WishfulWork-2.0.2-x64-setup.exe` |
| 合并 | `dev/t3-iter-7` → `main`（`--no-ff`） |
| Tag | `work-debt-clearance-20261117` |
