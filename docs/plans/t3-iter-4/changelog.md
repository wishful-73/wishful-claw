# t3-iter-4 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-3/changelog.md`](../t3-iter-3/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。

---

## 09:45 T-293 / T-294 出包验证：产物名与版本资源都对上了

`npm run build:tauri:bundle` 跑完（AOT worker 约 2 分钟 + Rust release 3m11s + NSIS）。

**产物名**：`WishfulWork_1.0.6_x64-setup.exe`（37.06 MiB）—— 无空格。
**新 exe 版本资源**：`FileDescription = WishfulWork`、`ProductName = WishfulWork`。

**踩到一个坑，顺手清了**：`build-tauri.mjs` 的归集逻辑是
`readdirSync(nsisDir).filter(endsWith('.exe'))` 然后逐个 `collect` —— **只拷不删**。
所以改名后 `release/` 里同时躺着新旧两个包：

```
Wishful Work_1.0.6_x64-setup.exe   36.88 MB   ← 旧（带空格）
WishfulWork_1.0.6_x64-setup.exe    37.06 MB   ← 新
```

手工删掉旧的。**这是个会反复踩的坑**：以后每改一次 `productName` / 每出一个版本，
`release/` 就多一个包，装错的风险一直累积。已登记 **T-295**（构建收尾清理非本次产物），
不在本轮改代码 —— 脚本改动要重跑一遍构建才敢说验过。

`release/` 不进 git（已 gitignore），仓库无产物污染。

## 09:25 T-294 安装目录带空格：`productName` 一个字段兼了四职

兄弟：「安装目录我不希望有空格，这样让人很难接受。」

根因：`productName` = `"Wishful Work"`，而 NSIS 默认安装目录**直接取它**
（`currentUser` → `%LOCALAPPDATA%\<productName>`）。兄弟装到 `D:\software\Wishful Work`，
目录名那节仍带空格。

更麻烦的是这名字兼着四处：`FileDescription`/`ProductName`（任务管理器组名）、
安装包文件名、控制面板显示名、开机自启注册表值名。

**改法是把「标识」与「显示名」拆开**，原来 `brand::PRODUCT_NAME` 一个常量管两件事：

| 常量 | 新值 | 管什么 |
|---|---|---|
| `PRODUCT_NAME` | `WishfulWork` | 安装目录 / 安装包名 / `FileDescription` / 自启值名 |
| `WINDOW_TITLE` | `Wishful Work`（不变） | 窗口标题 / Alt-Tab / 托盘悬停 |

`display_name(false)` 从 `PRODUCT_NAME` 改指 `WINDOW_TITLE` ⇒ **prod 的标题和托盘一个字没变**。

新增测试 `product_name_has_no_spaces` 防手滑改回去。

历史遗留查过：`HKCU\...\Run` 里从来没有 `Wishful Work` 项，自启值名改名无孤儿。
旧目录 `D:\software\Wishful Work` 不会被覆盖，要手动删。

验证：`cargo test` **505 tests / 504 passed / 1 ignored / 0 failed**。真机待装包验。

## 09:15 T-293 安装向导中文化：`bundle` 里原来一个 `windows` 键都没有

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
