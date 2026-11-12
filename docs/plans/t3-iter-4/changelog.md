# t3-iter-4 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-3/changelog.md`](../t3-iter-3/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。

---

## 10:0x T-293 安装向导中文化：`bundle` 里原来一个 `windows` 键都没有

兄弟：「安装步骤有点繁琐」。

查下来根因不是步骤多（一共就 4 页），是 **`bundle.windows.nsis` 从来没配过**，
走 Tauri 默认 `languages: ["English"]` ⇒ 中文系统上向导**全程英文**。

`tauri.conf.json` 补 `windows.nsis` 五键：`installMode: currentUser`（显式写死，防默认变更后弹 UAC）、
`languages: ["SimpChinese"]`、`displayLanguageSelector: false`、`installerIcon`、`startMenuFolder`。

**没去掉目录选择页** —— 兄弟自己把新壳装到了 `D:\software\Wishful Work`，那个页有用。

验证：`JSON.parse` 通过；`cargo-sandbox check` → `Finished dev profile in 2.05s`。真机待装包验。

## 09:5x 迭代开张：只建骨架，没动代码

从 `dev/t3-iter-3` 切出 `dev/t3-iter-4`（base `41e1e71`）。

本迭代不新开战线，输入全部来自 t3-iter-3 的移交清单和 dev 测试回执，见 [`plan.md`](./plan.md) §二。
刀序 8 刀，刀 0 是 T-284 装包复测 —— 那刀要兄弟装机，验完能一次关掉一整条。

**没做的事**：老单（T-271 / T-274 / T-279 / T-284）**不搬**到本迭代目录。
理由写在 `plan.md` §六：它们在 t3-iter-3 的上下文里登记，搬走会断掉那边 changelog 的引用；
要动它们时在原文件追加「t3-iter-4 接手」段。
