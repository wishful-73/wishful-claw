# t3-iter-4 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-3/changelog.md`](../t3-iter-3/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。

---

## 11:02 订正 §6.2 第二处错账：T-274-A 早修完了，我写成「未实施」

收尾时自己复核移交清单，发现表格里写着：

> `T-274-A CaptureAppWindow` | ✅ 根因已定位 | 修法明确（三处换 `get_window("main")`），未实施

回头查证据，**三处都对不上**：

1. `T-274-A-capture-self.md` 状态行原文是「**第一层已修 + 实测通过（2026-11-11 19:4x）**；第二层未再出现，判定不存在」
2. `Select-String` 扫 `src/tauri/src` 全部 `.rs`，`get_webview_window("main")` 只剩 **3 处，全是注释**（`boot_window.rs:225`、`tray.rs:111`、`local_channel.rs:35`），没有一处真调用
3. 文件实际在 `src/tauri/src/desktop/capture.rs`，不是我在清单里写的 `capture.rs` —— 说明我抄的是 **11-10 的旧分析**，没回查 11-11 的修复记录

顺带核了 T-274-B（tool-routing）：状态行「已修 + 量具有硬闸（2026-11-11 19:0x）」，也是收口状态。

**根因跟 10:30 那笔一模一样**：照「待办」抄，没回查老单状态行。两笔错账同一个毛病，说明这不是手误，是流程缺一步 —— 收尾时必须逐条 `Select-String '状态'` 扫一遍原单，不能凭记忆填表。

已改 §6.2 该行，并注明订正来源。

---

## 10:30 迭代收尾：翻出一笔造假账，刀序从 10 刀砍到 3 刀

兄弟：「先迭代收尾，文档欠账这些处理完了没」。查下来**没处理完，而且有一笔大账错**。

### 账错：5 刀在排期里是「待修」，实际早就修完了

开张时 plan §2.3 那批浏览器回执缺陷（BUG-A 身份矛盾 / BUG-B 并发串台 / 截图口径 /
`Evaluate` 漏 `return` / `GetContent`+`Click` 回执），我按「待修」排成了 T-286 ~ T-289、T-292
五刀。收尾逐个回查老单才发现：**它们全在 t3-iter-3 的 T-265 里实施过**，
状态白纸黑字写着「✅ 已实施，门禁全绿；dev 待复核」，代码落点也列了五个文件。

同一笔账里还有两条：

| 刀 | 原写法 | 实际 |
|---|---|---|
| T-290 | 「T-279 `pane:create` 挂起：定根因」 | 根因（rAF 等帧）**已被 T-281 修掉**，只剩 §7.5 的兜底没做 |
| T-291 | 「T-271 Ctrl+V」 | 这条倒是真的没修 —— 全表唯一一条代码没动过的 |

**根因不是笔误，是流程缺一环**：写 plan 时照着手上的「待办清单」抄，
**没回查对应老单的实际状态**。再晚一轮，就会照着假账去重复实现已经修好的东西 ——
那是最贵的一种浪费，比不干活还糟。

### 处置

1. **不建那 5 张需求单。** 造 5 份内容与 T-265 重复的单子只会让下次回溯更乱；
2. 刀序重排：10 刀 → 真实剩余 **3 条**（T-284 待装机 / T-271 真未修 / T-279 §7.5 判不做）
   加 1 条复核（T-265 六项）；
3. **T-286 ~ T-292 记为作废空号**，不回收、不重用、不回填 —— 空号是「当时确实打算做、
   后来证明不该做」的记录，填上别的需求才是真骗人。后续新需求从 **T-297** 起；
4. 三份老单（T-284 / T-279 / T-271）按 plan §六 的约定，**在原文件追加「t3-iter-4 接手」段**，
   不复制新单。

### 收口口径

**按「账目对齐」收口，不按「全部做完」收口。** 剩余四条里两条卡在兄弟这边
（装包 / 手测），不是我在代码上绕就能推进的。硬撑着不收口，只会让下个迭代接着啃假账。

### 改动文件

`plan.md`（§2.3 重写 + 刀序重排 + §五收口判据 + §五之二收口结论 + §6.1 空号说明 +
§6.2 移交清单）、`progress/t3-iter-4.md`、`PROGRESS.md`（t3-iter-4 行）、
`requirements/T-293.md`（状态行）、`t3-iter-3/requirements/T-271.md` / `T-279.md` / `T-284.md`
（各加接手段）。

**没有代码改动**，纯文档。

## 10:10 T-295 / T-296 安装包命名与清理：第一版修法被自己证伪

兄弟两条：「安装包能统一成 `WishfulWork-1.0.6-x64-setup.exe` 么」+ 上一轮那个包名带空格的老包问题。

**T-296 改名**：Tauri 的 NSIS 产物名在 `bundler/nsis/mod.rs` 里是
`format!("{product_name}_{version}_{arch}-setup.exe")`，**写死，无配置项**
（`bundle.windows.nsis` 十几个键没有一个能改文件名）。所以在归集到 `release/` 时改：

```js
function deliveryInstallerName(tauriName) {
  const m = /^(.+?)_([^_]+)_([^_]+-setup\.exe)$/i.exec(tauriName)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : tauriName
}
```

只换前两个下划线，不全局替换；匹配不上原样返回。连带改了 `.sig` 名和
`latest.json` 里的下载 URL —— 后者最容易漏：文件名改了清单没改，签名构建才会暴露成 404。

**T-295 清理，第一版是错的，值得记**：

第一版只做了「归集完删掉 `release/` 里不在本次名单的 `*-setup.exe`」。
跑完一看，`release/` 里躺着**三个**包 —— 旧包因为也被归集了（还跟着改了名），
它**在本次名单里**，「不是本次产物」这条判据对它自己失效。

第二版才想明白：**判据必须收在归集入口，不能收在出口**。出口只能看见「拷了什么」，
而错的是「拷了不该拷的」。改成按 `<productName>_<version>_` 前缀过滤，匹配不到硬失败
（不 fallback 到全量收 —— 静默兜底正是这个坑的成因）。

**验证**：`bundle/nsis/` 里故意留着改名前那个 `Wishful Work_1.0.6_x64-setup.exe`，
重跑 `--bundle --skip-worker`，日志打 `清理旧产物：Wishful Work-1.0.6-x64-setup.exe`，
`release/` 里只剩 `WishfulWork-1.0.6-x64-setup.exe`（37.04 MB）。

门禁：mojibake 2800 文件全绿 / file-size 60 超行 55 豁免 5 待拆分 0 无标记。

**附：WebView2 那 6 个进程为什么不在我们组下（结论，别再查）**

抓了现役 `msedgewebview2.exe` 的命令行，`--webview-exe-name=wishful-work.exe` ——
身份是绑着我们的，但**任务管理器按 exe 文件归组**，`msedgewebview2.exe` 是微软的 exe，
结构上就分不进去。同一份命令行里 SearchHost.exe、wetype_update.exe、BingWallpaper.exe
三家的 WebView2 进程也各自独立成组，不是我们做错了。

名字里那个 `WebView2: <AppName>` 读的是**宿主 exe 的 `FileDescription`**，
T-294 把 `productName` 改成 `WishfulWork` 之后自动跟着变，重装即生效。
剩下 `WebView2 管理器` / `GPU 进程` / `实用工具: xxx` / `Crashpad` 不带应用名 ——
那是 `msedgewebview2.exe` 自己的文件描述，没有开关。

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
