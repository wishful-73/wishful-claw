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

迭代 9 §十移交 + 知识库未处理条目，共 6 条真 bug + 4 组验收债，清单在
[plan §三](../plans/t3-iter-10/plan.md)。老大没点单之前不擅自动手。

## 口径备忘

- 讨论态不改码不提交；只有说「动手」才切实施态。
- 一个需求一个 commit；迭代内不 push，收尾合 main + tag 才一次推。
- 发布流程照走（先出包 → 再跑门禁 → 再合并），只砍对外渠道；代理 agent 自己拉起，推完关代理。
