# t3-iter-17：门禁两处漏子 + 时间轴详细（T-579）+ pwsh 本机优先（T-580）+ 超预算图像不撒谎（T-596）

- 状态：**✅ 已收尾**（2026-12-05 11:5x 开，2026-12-07 10:4x 收尾）
- 版本：`2.0.15`（安装包 `release/WishfulWork-2.0.15-x64-setup.exe`，16,770,903 B / 15.99 MiB）
- Tag：`v2.0.15`
- 分支：`dev/t3-iter-17`
- Plan: [`docs/plans/t3-iter-17/plan.md`](../plans/t3-iter-17/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-17/changelog.md)
- 需求编号：T-589 / T-590 / T-579 / T-580 / T-596（退出本迭代：T-575 退回公共池）
- 迭代定位：**先把门禁自己的两处漏子补上，再用剩下体量兑现老大点名的 T-579**；中途 12-07 老大又点进来两条（T-580 pwsh、T-596 超预算图像）。

## 为什么开这个迭代

公共池 6 条，按性质分两堆：bug 堆只有两条（T-589 `docs:index:check` 与 `core.autocrlf` 打架、
T-590 `check-version.mjs` 不核 `package-lock.json` 根条目），且都是脚本级小改；体量够，按 12-04
立的规矩加**一条**新需求当主线 —— T-579，它是老大 12-03 亲口说「下个迭代处理」的那条，不能一推再推。

三条判据（收尾逐条回答）：

1. 两条工具链 bug 都有**红→绿对照**，且**没有靠关校验换绿** —— ✅ T-589 归一后再比、T-590 补两条断言后再用 2.0.14 当正例跑。
2. T-579 ② 落地后 `compact` / `detail` 两档**一个像素都不许动** —— ✅ 见单据 §7.1；本迭代只动了极简档的折叠壳与限高。
3. T-579 ① **先复现定案再改** —— ✅ 12-05 读代码定案：两种读法都不成立，现状是「选完不关」，按诉求改成「选中即关」。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-589](../plans/t3-iter-17/requirements/T-589.md) | `docs:index:check` 逐字节比 CRLF/LF，干净检出必红 | ✅ 比较前两侧归一成 LF + 生成物钉 `eol=lf`；判据命令级 |
| [T-590](../plans/t3-iter-17/requirements/T-590.md) | `check-version.mjs` 不核 `package-lock.json` 两处版本号 | ✅ 补两条断言，2.0.13 那轮漏改能被抓住 |
| [T-579](../plans/t3-iter-17/requirements/T-579.md) | 时间轴详细：① 浮层选中即收起 ② 极简档「折叠块 + 顶部统计 + 限高」 | 🔍 代码完成、**待老大肉眼验**（样式类丑单独登记 T-598，不在本单） |
| [T-580](../plans/t3-iter-17/requirements/T-580.md) | pwsh 优先用本机已装的那份（自动检索，不给用户配置入口） | 🔍 代码完成、**待老大验**；本机无独立安装的 pwsh，只能在装着 7.x 的机器上看日志「使用本机已装」 |
| [T-596](../plans/t3-iter-17/requirements/T-596.md) | 用户消息里的图超预算时，提示说「请 Read 落盘文件」，但粘贴的图从不落盘 | ✅ 文案 + 字段修正；**同日实测暴露断链**（壳侧根本没有 `image:persist-chat`）⇒ 补 `image::persist_chat`，CDP 实测真落盘 |
| [T-575](../../requirements/T-575.md) | 终端会话中途 `not found` + worker 重启 | ↩ 12-07 老大指令退回公共池：欠现场，不欠工 |

## T-579 为什么改了四轮

它是本迭代唯一的 UI 刀，也是唯一被反复打回的：

1. **12-05 首版**：极简档改成默认收起的折叠块。
2. **12-05 12:31 → 17:35 → 20:36 三次口径修正**：先「极简默认展开 + 50vh 封顶」，再「执行中折叠块收敛为极简档专属」，
   再「结束后三档一律收起」。
3. **12-06 17:35 / 17:46**：紧凑档执行中也封顶；执行中只有极简档封高度，70vh → 60vh。
4. **12-07 09:19**：老大实测「高度还是太高 / 不出新内容显示历史 / 滚一下标题不见了」—— 三条现象全在同一个盒子上：
   滚动容器没跟底（抽 `CappedMessageShell`）、折叠块 header 跟着滚走（加 `stickyHeader`）、60vh → 40vh。
   顺带把执行中的内层 run 限高关掉 —— 内层 60 比外层 40 高，滚轮先被内层吃掉，正好伪装成「不出新内容」。

教训写进 changelog：**先确认自己封的是不是用户看的那一层**（前两刀都封在过程壳上，而正文 `text` / `thinking`
挂在过程壳外面，一样能把聊天窗撑长）。

## 门禁（收尾实测 2026-12-07，出包之后）

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **134/134**（上一轮 133，本轮 T-580 / T-579 带来的用例 +1） |
| `npm run test:rust` | **636 passed / 0 failed / 1 ignored**（上一轮 631；+5 来自 T-596 的 image 单测） |
| `npm run build:worker` | 0 警告 / 0 错误 |
| `npm run typecheck` | node / web / test 三道全过（含在 `ci:checks` 内） |
| `node scripts/check-file-size.mjs` | 超行 74 · 豁免 60 · 待拆分 14 · **无标记 0** |
| `npm run build:tauri:bundle` | ✅ `WishfulWork-2.0.15-x64-setup.exe`（release 里 2.0.14 已清） |

**收尾时补的一刀**：`src/tauri/src/image.rs` 因 T-596 涨到 604 行，撞 500 行门禁。按既有先例
（`bridge.rs` + `bridge/tests.rs`）把 224 行单测外移到 `src/tauri/src/image/tests.rs`，主文件回到 377 行；
`cargo test image::` 20/20 仍过。

## 收尾动作（2026-12-07 10:4x）

- 版本号同步到 `2.0.15`：`package.json` / `package-lock.json`（根 + `packages[""]`）/ `src/tauri/Cargo.toml` /
  `Cargo.lock` / `tauri.conf.json` / `nsis/installer.nsi`（`VERSION` + `VERSIONWITHBUILD`）六处。
- 出包：只走 `npm run build:tauri:bundle`；`release/` 内旧包清掉，只留本轮产物。
- Git：`--no-ff` 合回 `main`；tag **`v2.0.15`**（按 12-04 新规，tag 一律就是版本号，不再起名字）。
- 对外渠道（官网 / GitHub Release / 更新源）**不做**。

## 交接下一轮

- **T-579 样式**（T-598，公共池）：功能已过，丑的地方等老大发截图补「哪里丑」；调高度只改 `deriveMessageCap` 一个数。
- **T-580 只剩验证**：找一台自己装过 pwsh 7.4+ 的机器，看启动日志是否写「使用本机已装」。
- **T-575 仍等现场**：不要无证据地再查一遍，账本快照（单据 §四）能在复发时直接定案。
- 公共池里 T-587（终端面板默认隐藏）/ T-588（dev 日志等级）/ T-591（终端面板渲染重叠）/ T-592（图片预览缩放旋转）/
  T-597（图片统一落盘 + 定期清理）本轮**全部未动**，口径原样保留。
