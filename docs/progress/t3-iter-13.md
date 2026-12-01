# t3-iter-13：设置页运行时段收尾 + 真机四面补帖

- 状态：**✅ 已收尾**（2026-11-30 开，2026-12-01 收尾）
- 版本：`2.0.11`
- Tag: `work-installer-net-20261201`
- Commit: 合并 `--no-ff`，见 tag
- 分支：**`dev/t3-iter-13`**（从 `main` 的 `b4e9b48` 切出 = t3-iter-12 收尾 merge；已合并，可删）
- Plan: [`docs/plans/t3-iter-13/plan.md`](../plans/t3-iter-13/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-13/changelog.md)
- 需求编号：**T-532 起**（T-532 ~ T-543，共 12 条，其中实施 10 条、下轮探讨 2 条）
- 迭代定位：**把 2.0.8 新长出来的设置页瑕疵收干净，顺手把真机上「用一次就撞」的几条规格外形状补上。**

## 为什么开这个迭代

开轮时账上剩三类东西：已量完只等拍板的内存优化（T-522 / T-523）、一直没排上的插件事件欠账（`agent/*`）、以及不占迭代的人眼验收总账。三条都写进了候选，但最后选的是刚登记的 **T-532** —— 它是 2.0.8 自己长出来的毛病（装的时候一片死寂、装完两边读数打架），人还在等那一轮，不推去下一轮。

真正把这个迭代撑开的是老大在真机上的连续遭遇：**422 断轮 → 截图太大就断 → 读大文件被腰斩 → GitHub 连不上装不了 pwsh → 装完没有桌面图标**。五条都是「自己发的形状 / 体积不合规范，靠上游宽容度活着」，或者「同一份代码在另一台机器上就是走不到」。

## 本迭代单据（十二条）

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-532](../plans/t3-iter-13/requirements/T-532.md) | 设置页「运行时」两段：锚点缺项、位置该在底部、pwsh 装没装两边读数打架 | 🔧 6 刀落地，本机 dev 已验；剩断网 + 那台机器待验 |
| [T-533](../plans/t3-iter-13/requirements/T-533.md) | 自定义插件要按 dsh 形状装进来、拿到全部插槽与座位 | 🔧 三刀落地，等人眼点一次 |
| [T-534](../plans/t3-iter-13/requirements/T-534.md) | 「自定义扩展」页去留：清 T-297 遗留验证残留 | 🔧 清理半已落；页面改名待拍板 |
| [T-535](../plans/t3-iter-13/requirements/T-535.md) | 出包脚本自相矛盾：`sidecar/node.exe` 一处必须在、一处主动删 → `build:tauri:bundle` 永远 exit 1 | ✅ 已修（2.0.8 出包验证） |
| [T-536](../plans/t3-iter-13/requirements/T-536.md) | pm 跨会话派单断在 422 `messages.241.tool.content.str`：content 写成 parts 数组，422 既不重试也不算「请求被拒」 | ✅ 刀 1 + 刀 2，待真机复验 |
| [T-537](../plans/t3-iter-13/requirements/T-537.md) | 截图全尺寸 PNG 直发（4.56 MB → base64 6.08 MB），无发送预算，「图太大」类 400 认不出来 | ✅ 三刀（壳侧编码阶梯 / C# 硬闸 / marker），截图链路老大 10:38 已验 |
| [T-538](../plans/t3-iter-13/requirements/T-538.md) | 读文件必被 32KB 腰斩（Read 还落不了盘）+ 2000 行静默夹紧 | ✅ 三刀（字节预算整行窗口 / 结构索引 / 免全局腰斩），新套件 28 条全绿 |
| [T-539](../plans/t3-iter-13/requirements/T-539.md) | 常驻终端要不要从 node-pty（sidecar）迁到 C# 原生 PTY | ⏸ 下迭代探讨（本轮不做） |
| [T-540](../plans/t3-iter-13/requirements/T-540.md) | Octopus 其它模块可复用盘点（Git worktree / shell 解析 / SSH 隧道） | ⏸ 下迭代探讨（本轮不做） |
| [T-541](../plans/t3-iter-13/requirements/T-541.md) | 工具链升级 .NET 11 正式版（SDK 11.0.100 / runtime 11.0.0） | ✅ 已完成（worker 19.23 → 19.18 MiB） |
| [T-542](../plans/t3-iter-13/requirements/T-542.md) | pwsh 下载：GitHub 直连不通的用户没兜底 → 加 `v6.gh-proxy.org` 转发 | ✅ 已实施（直连优先、失败转转发；校验仍只信官方 `hashes.sha256`），待真机复验 |
| [T-543](../plans/t3-iter-13/requirements/T-543.md) | GUI 双击安装后桌面没有快捷方式（开始菜单项待分辨） | ✅ 已修（`installer.nsi` 改无条件建图标），待真机复验 |

## 交付要点

- **422 不再沉默**：422 与 400 同权（不再当可重试），`tool.content` 恒为 string，图片改走紧随的 user 消息 —— 偏离规范的那一段从根上不发出去。
- **截图走编码阶梯**：壳侧按尺寸逐级缩（最末才降像素），C# 侧单图 / 合计预算硬闸，认不出的「图太大」类 400 落成 marker 而不是断轮。三处都在，任何一处单独失效都还能拦住。
- **读文件换窗口**：按字节预算切整行窗口 + 结构索引，不再有全局 32KB 头尾截断，中段不再永久丢失。
- **下载层长出一条兜底路**：`SourceGate` 按一轮安装记源，直连不通自动转 `v6.gh-proxy.org` 转发；转发只搬运不背书，摘要仍只认官方 `hashes.sha256`。
- **安装器**：桌面快捷方式改为无条件创建（尊重 `/NS` 与 `/UPDATE`），修掉「GUI 双击装完什么都没有」这条从 T-301 起就存在的洞。

## 门禁

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **130/130** exit 0（141.9 s，含 `test:rust` 31.7 s） |
| 版本守卫 | 六处一致 **2.0.11**（本轮补上 `package-lock.json` 根条目历史欠账） |
| 出包 | `release/WishfulWork-2.0.11-x64-setup.exe` **15.83 MB**（构建 521.6 s） |
| worker | .NET 11.0.100 AOT，**19.18 MiB** |
| 已知红 | `npm test -- --csharp-only` 3 条既有欠账（Goal 断言 / RequestBuildAllocation 载荷 / ShellSelfGuard 硬编码路径），**不进 `ci:checks`**，留待下轮 |

## 移交下一轮

- **T-539 / T-540 两条待探讨**，共同前提先说清：**Octopus 仓无 LICENSE（代码不可复制，只能读思路）**。
- **真机待验五项**：T-536（422）、T-537（点击坐标）、T-538（大文件读手感）、T-542（连不上 GitHub 时 pwsh 能不能装上）、T-543（桌面快捷方式 + 开始菜单）。
- **三条既有回归红**要清（见上表），别当成 2.0.11 引入的。
- **人眼验收总账**：`docs/manual-verification.md` 里 G 节本轮新增两条（桌面快捷方式 / 开始菜单），合计 32 条待老大统一过。
