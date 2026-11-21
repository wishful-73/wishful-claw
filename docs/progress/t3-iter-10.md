# t3-iter-10：市场路由断链与迭代 9 移交欠账

- 状态：**🔧 进行中**（2026-11-20 开）
- 版本：`2.0.4`
- 分支：**`dev/t3-iter-10`**（从 `main` 的 `a4defbe` 切出 = t3-iter-9 收尾 merge）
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

## 待拍板的路

台账已立：[`backlog.md`](../plans/t3-iter-10/backlog.md)（2026-11-21）。逐条带坐标与严重度。

| 类别 | 条数 | 状态 |
|---|---|---|
| 真 bug（**T-453 / T-454 / T-455**） | 3 | ⏳ 已立单，待老大点单 |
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
| [T-454](../plans/t3-iter-10/requirements/T-454.md) | 全局任务无单一事实源 | 四项根因已逐条定位；刀 3 形态待拍 |
| [T-455](../plans/t3-iter-10/requirements/T-455.md) | `DbCronTools.List` 偶发 `ObjectDisposed` | **未定位**，已写排除项与取证手段 |

另外 a（插件 `/api` 子路径）**不立单**：查证时发现已被 **T-444** 修掉并真机验过三条判据。

## 口径备忘

- 讨论态不改码不提交；只有说「动手」才切实施态。
- 一个需求一个 commit；迭代内不 push，收尾合 main + tag 才一次推。
- 发布流程照走（先出包 → 再跑门禁 → 再合并），只砍对外渠道；代理 agent 自己拉起，推完关代理。
