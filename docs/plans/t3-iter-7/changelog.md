# t3-iter-7 变更日志

> 本迭代从 2026-11-16 起。此前的日志在 [`../t3-iter-6/changelog.md`](../t3-iter-6/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

---

---

---

---

---

---

---

---

## 16:15 收尾：2.0.2 出包 —— 顺手挖出第六处版本号

老大 15:24「这些都是过了的，你又拿出来说干嘛。。根据 agents.md 进行迭代收尾」。

收尾这几步，全绿：

1. 台账回填：`manual-verification.md` 的 D3 由 ❌ 改 ✅ dev 2026-11-17（pty 复用已通）；`platform-ledger/detail/03-terminal-pty.md` 补 T-336 ~ T-365 一行，并注明「清理全在 `stripSentinel`，换平台无需重做」。
2. 版本 2.0.1 → 2.0.2，五处 + 第六处（见下）。
3. 文档收口：`t3-iter-7.md` 标 ✅ 已完成 / Tag `work-debt-clearance-20261117`；`PROGRESS.md` 的 t3-iter-7 行改 ✅ 已收尾；`plan.md` 的 T-331 改 ✅ 已验（T-359 CDP 实测）。
4. 门禁 `npm run ci:checks` → **86/86**。
5. 出包 `npm run build:tauri:bundle` → `release/WishfulWork-2.0.2-x64-setup.exe` 37.37 MB；exe 的 FileVersion / ProductVersion 均为 2.0.2；`release/` 内无 2.0.1 残留。

**新发现：NSIS 模板是第六处版本号。** 第一包打出来文件名是 `2.0.2`，模板里还挂着 `!define VERSION "2.0.1"` —— 正是 T-315 那种「文件名新、装进去旧」。`scripts/check-nsis-template.mjs` 红了才抓到。两件事：

- `src/tauri/nsis/installer.nsi`（53/54 行）改 `2.0.2` / `2.0.2.0`，**第一包作废重打** —— 模板是进包的，只改文件名没用。
- `AGENTS.md` 那张清单原写「版本号同步 4 处」，漏了它 → 改成「5 个文件 / 6 个位置」并补一行。这是**文档欠账，不是新 bug**：脚本早就在核，只是没人把第六处写进清单，手改版本号的人照着清单走就会漏。

边界：`VERSIONWITHBUILD` 是四段式（`2.0.2.0`），与三段版号不同源，脚本只比对前缀 —— 将来升 `2.1.0` 时别写成 `2.1.0.0.0`。

---

## 15:03 T-365 实施：早返回才是病根 —— 0 行都不处理，只改正则永远救不了

老大 14:48「根据开发工作流开始推进」。选了「必做 + C 宽松丢弃 + ③b 放宽」，A/B 不做。

- **真病根在 `stripSentinel` 的早返回**：`if (!text.includes(SENTINEL_PREFIX)) return text`。token 被重绘盖掉时文本里根本没 `__WC_DONE_`，函数**一行都不处理**直接返回原文 —— 所以 T-336 那套「以 token 为锤点、前面碎片可选」的正则再完美也没机会跑。改成「有 token **或** 有 `$wc*` 痕迹」才进入处理。
- **新增 ③c `stripWrapperResidue`**（不依赖 token 的兜底）：逐行看，同一行出现 **≥2 个**包装特征（`$wcok`/`$wccode`/`$wcres`/`if ($null -ne`/`} elseif (`/`elseif ($wcok)`）⇒ 从第一个特征（连同 ` ; `）删到行尾；另有一条单独规则吃 `:LASTEXITCODE = $null` 残段（帧A 第二行）。阈值 2 是给「用户自己 echo `$wcok`」留活路。
- **③b 放宽**：`(?:\$[A-Za-z]{0,3})?` —— `$` 改可选，实测 `PS D:\claw\wishful-work>> echo` 根本没画 `$`。
- 逐行处理用 `split(/(\r?\n)/)` 保留分隔符，**不碰行尾换行与行尾空白**（T-340 红线）。

**判据**：`tests/terminal-sentinel` 47 → **67 项**，⑨ 把 dev 第三/四次 `start` 的两帧**逐字**喂进去（断言不含四个内部变量、用户命令与输出行还在），⑩ 盖 `PS …>>` 与「提示符后重定向不误伤」。

**真机（dev 壳渲染层 CDP 9334）**：不在测试副本上验，而是 `import('/@fs/D:/claw/wishful-work/src/shared/terminal-sentinel.ts')` 直接拿**正在跑的那份代码**——两帧 `clean:true`，`PS …>> echo x` → `PS D:\claw\wishful-work>echo x `，用户自己的 `code=$LASTEXITCODE` 保留。探针 `.wishful-work/notes/t365-live-check.js`。

**顺手修了 T-364 的一个真 bug**：门禁里 `test:clean-target` 红，查出来是 `newestMtime` 从 `st.mtimeMs` 起算，把**目录自身**的 mtime 也算进了排序 —— 而目录 mtime 只反映「增删条目」，不代表编译时间（注释早这么写着，代码却与注释矛盾）。两个同时创建的目录撞在同一时钟粒度时排序相等，稳定排序留下字典序在前的旧目录。改成目录只看子项，39 项稳定通过。

**已知边界**：用户输出里同行出现 ≥2 个包装变量名（`echo "$wcok $wccode"`）会被当成包装段删到行尾；`echo X > echo X` 的重复帧不去重（不含包装变量，不污染退出码，去重要猜）。

**还剩**：pty 40 列折行现场连发 4 次的复测（需 dev 实例跑真实终端），属老大真机验收。`ci:checks` **86/86**。

---

## 14:36 T-365 登记：终端回显清理的**验收缺口**（T-336 判据假通过 + T-346 只修一半）

dev 壳第四轮反馈，两条都成立。老大 14:32「修不好感觉也无所谓吧，这些无伤大雅呢」——**只登记，不动代码**。

- **T-336 判据 1 是假绿**：只问「tail 含不含 `__WC_DONE_`」。`ECHO_WRAPPER_PATTERN` 拿 token 当唯一锚点、前面碎片全靠「向左吃」，而折行重绘把 token 整个盖掉时，锚点不存在 ⇒ 一个前缀都吃不到 ⇒ 整段漏出。字面过了，**过是因为锚点自己没了，不是被剥离**。漏出的是 `$wcok / $wccode / $wcres / $LASTEXITCODE` 和内截 `if (` 语法。
- **T-346 ③b 只盖一种形态**：`/^(PS [^\r\n]*?>)\$[A-Za-z]{0,3}> /gm` 要求真假提示符之间有 `$`；实测的 `PS D:\claw\wishful-work>> echo …`（重绘把 `>` 写两个、没 `$`）和行中的 ` > echo reused-probe-A` 都够不着。
- 为什么不是纯美观：`$LASTEXITCODE` 这类字面量进了**模型上下文**，agent 可能当成上一条命令的真实退出码引用 —— 「错误信息污染推理」。
- 修法已写进单里不实施：必做是只加断言（tail 不许出现那四个字面量）+ 用这俩帧的逐字字节做 40 列夹具；候选 A 压短包装（40 列装不下，否）、B 退出码走带外（要动 T-304 协议，另立单）、C 宽松丢弃（同行≥两个包装特征就整行丢，推荐）。
- T-336 / T-346 两张单的状态行各挂了一条 ⚠️ 指针，免得以后拿「✅ 已修（0/6）」当结论。

---

## 14:10 T-364 `src/tauri/target` 32.84 GB → 6.89 GB：断源 + 两轮清理 + 接进打包

老大 13:47「推进吧」。三刀全落地。

- **A 断源** `src/tauri/Cargo.toml:142-154`：新 `[profile.dev]`，`incremental = false` + `debug = "line-tables-only"`。pdb **237.5 → 94.2 MB**；首次全量重编 cargo 侧 **1m37s**；连起两次 `dev:full` 后 `debug/.fingerprint/wishful-work-*` **3 → 3**、mtime 没动（第二次 cargo 直跑 exe 不重编）—— 这就是「不再多一份」的硬凭据。那 3 份是 bin / build-script / run-build-script 三个**不同单元**，不是分叉。
- **B 清理脚本** `scripts/clean-cargo-junk.mjs`：默认 dry-run，`--apply` 才删，删前卡 `cargo`/`rustc` 占用；规则是「同一个 crate 的多个编译单元只留 mtime 最新的那一份」，`deps` 里同 hash 的 `.exe/.pdb/.d` 整组同留同删；`bundle/nsis` 只留当前版号。两轮真删：**4,201 项 / 25,103 MB**（6.6s）+ **1,277 项 / 2,822 MB**（1.7s）。第二轮是改 profile 引发全依赖重编后的新分叉 —— 说明「断源」不是一次性的，改动 profile/依赖后必须再清一次，这也是它得接进打包流程的理由。
- **B 补口** `--drop-incremental`：`incremental = false` 后每个 crate 恰好只剩一份旧单元，默认规则永远够不到 —— 实测 **2,025.5 MB 死数据**，其中 `wishful_work-3i0r56mox7j3w` 1,259.6 MB（旧 profile）、`wishful_claw_shell-2npjbez9jcnly` **765.7 MB（已退役 crate，源码随 T-363 删了）**。开关语义：开增量就不许带。
- **C 接线**：`package.json` 加 `clean:target` / `clean:target:apply` / `test:clean-target`；`build-tauri.mjs` 的 `--bundle` 收尾自动跑 `--apply --drop-incremental`（失败只提示不阻断，`--skip-clean` 可跳）；`tests/clean-cargo-junk` 断言 **33 → 39 项**（新钉「整目录丢 / 只丢增量、指纹与 deps 不跟着走」）；门禁 **85 → 86**。

`npm run ci:checks` **86/86 通过**（`test:rust` 86.9s，总 150.4s）。

**操作前提**：`dev:full` 用 `cargo run`，dev 壳活着 `cargo.exe` 就常驻，清理器会拒绝 `--apply` —— 实测必须「停 dev → 清 → 再起」。没给这个场景开口子，因为「cargo 在跑就不许删」是脚本最重要的安全阀。

**代价（实测）：每跑一次 `--apply` ≈ 一次全量重编（≈2 分钟）。** 本轮第三次起 dev 时 511 个 crate 从头编。原因：`deps/` 里同一个 crate 存着多个 hash 的 `.rlib`，「哪个是活的」由 fingerprint 决定，mtime 最新未必是活的那份，删错就重编。取舍：不删则 `deps` 只增不减（第一轮光 deps 就 7 GB），删就付一次重编 —— 所以它**只接在 `build:tauri:bundle` 收尾，绝不接进 `dev:full`**。

**未验**：`build:tauri:bundle` 真跑一遍（接线是读代码 + 单测，没真打)；老大真机验收。

**已知残留**：`debug/wishful-claw-shell.exe`（22.0 MB）+ `.pdb`（152.2 MB），11-05 退役原型的根目录残留，无 hash 后缀不在规则内，为免规则写得太聪明（去猜「哪个 exe 还有源码」）本次不碰。

---

## 12:10 T-362 文件树：点开头的归「显示隐藏文件」开关，贵的非隐藏目录维持置灰

老大 11:47「根据你的推荐来推进」。一条分界线：**名字是否以 `.` 开头**。

- **新文件** `cowork/file-tree-hidden.ts`（纯函数，可单测）：`IGNORED_DIRS` 只留 8 个**非**点开头贵目录（`node_modules` / `dist` / `build` / `out` / `target` / `coverage` / `__pycache__` / `venv`），`isHiddenName`、`filterHiddenEntries`。旧 17 项名单里的 `.git` / `.next` / `.nuxt` / `.venv` / `.cache` / `.idea` / `.vscode` / `.turbo` / `.parcel-cache` 全部退位给开关。
- `use-file-tree.ts`：`showHidden`（默认 `false`），`loadDir` 先过滤再排序，依赖加 `showHidden` ⇒ 一勾就重载。
- 入口：**当前真挂载的只有 agent surface**（`AgentFilesPanel` → `FileTreePanel surface="agent"`），所以勾选加在 `agent-file-tree-toolbar.tsx` 搜索框右侧；`file-tree-header.tsx` 的 card/compact 两个变体同步加了同一个控件（`agent` surface 本来 `return null`）。`tree-item.tsx` 一行没改 —— 点开头不再进名单，`isIgnored` 自然为假。
- i18n：`fileTree.showHidden` / `showHiddenHint`（zh+en）。
- 新用例 `tests/file-tree-hidden`：32 项断言（含「黑名单里不许出现点开头名字」这条不变量）+ `test:file-tree-hidden` 脚本 ⇒ 门禁 **84 → 85**。

**dev 壳 CDP 实测**：默认 23 行、点开头 0；勾上 32 行、点开头 9；点 `.wishful-work` 展开出 `image/notes/probes/workflow`（不再弹预览那个「1」），再点收起；取消勾选回 0；`node_modules`/`build` `opacity: 0.4` 照旧。

**未验**：SSH 连接下的同一套判据（代码同一条 `loadDir`，只换 IPC channel，但没在远端实跑）。`npm run ci:checks` **85/85 通过**。

---

## 11:55 T-363 退役 `experiments/` + 清 `out/`：换壳原型进历史，引用全部改写

**“选 C”，连带 `out/`** —— 换壳早就完事（现在跑的就是 `src/tauri/`），两份结论 `docs/archive/main-repo/S-306-tauri-shell.md`、`.../iter-v3-5/requirements/S-295.md` 里的数与截图都还在，源码继续留着只是历史灰尘。

**做了什么**
- `git rm -r experiments/`：**65 个跟踪文件**删除（历史里随时取回）；连本轮之前删掉的 `experiments/tauri-shell/target/`（2,352 MB）共腾 **~2.39 GB**。
- `out/` 直接删：**31.6 MB / 143 文件，0 个被跟踪** —— Electron 时代的构建输出，壳已在 T-170 之后移除。
- 引用不悬空：`README.md:26-27` 两行合成一行「已退役」、`README.md:68` 浮层硬结论改指 `src/tauri/src/overlay_window.rs`、`docs/project-structure.md:33` 删行、审计表 `:716` 划掉并注「已清理」、`T-329.md:204` 实验装置名后注退役、`.gitignore:129-141` 整段 `experiments/**` 规则删掉。
- 两份结论文档标题下各加一行**退役横幅**（引用的原型路径已不存在，结论以本文为准）。
- **故意不改**当时快照：`docs/archive/snapshots/project-baseline-2026-11-06.md`、`project-overview-2026-11-07.md`、`t3-iter-6/dev-feedback.md` —— 改它等于篡改历史。

**验证**：`experiments/`、`out/` 均 `Test-Path` False；`git status` 65 项 `D`；`npm run ci:checks` **84/84 通过**（125.8s，含 mojibake 2984 文件、typecheck 41.1s、rust 105.4s）。零代码改动，不动 `src/host/`（那是另一条线）、不动 `release/` 与 `build/`。

---

## 11:36 T-362 文件树：隐藏目录点开变成「弹预览」，登记「显示隐藏文件」开关

老大报「隐藏文件夹点击展开结果只显示了个 1」。翻代码，根因不是隐藏过滤写错，而是**根本没有隐藏这个概念**：
`fs:list-dir`（`src/tauri/src/fs/basic.rs:92`）不过滤任何条目，隐藏项照列；而 `IGNORED_DIRS` 命中的目录在
`tree-item.tsx:122` 被分流去 `onPreview` 而不是 `onToggle` ⇒ 点展开就弹预览面板（把目录当文件读，那个「1」从这儿来），
箭头永远不转，右键菜单还少半屏。而且口径不一致：`.git` 在名单里点不开，`.wishful-work` 不在名单里点得开。

**只登记，没动代码**（老大的要求是先登记再推进）。需求：文件树顶部加「显示隐藏文件」勾选，默认不勾 =
以 `.` 开头的条目一律不列；勾上则一律列出且可展开。修法分两刀：刀一加开关 + 统一口径（渲染层过滤，
不动 IPC 契约 —— `fs:list-dir` 还有 `project-archive-helpers` 等其它消费者）；刀二把 `IGNORED_DIRS` 里
「隐藏且便宜」（`.git`/`.idea`/`.vscode`）和「不隐藏但很贵」（`node_modules`/`target`/`dist`）拆开，
**推荐**：隐藏项勾选后一律可展开，非隐藏的黑名单维持现状 —— 这条待老大裁定。

---

## 11:4x T-361 升级丢登录态：换 UDF 路径时没搬旧 profile，现在补上「全新才接管」

老大报「装完新版本免费对话让重新登录，安装位置没变」。安装位置没变 ⇒ 变的是**浏览器 profile 的位置**：
T-249（`a37bbf8`，11-11 09:52）把 `pane:create` 从 Tauri 兜底目录 `%LOCALAPPDATA%\com.wishfulwork.desktop`
换到 `<data_dir>/webview`，省掉一整套 300 MB 进程组 —— 这个取舍是对的，错在没把旧目录里的登录态带过来。
证据对得上：旧目录 `Cookies` 最后写入 11-11 09:34（比换路径早 18 分钟，ASCII 命中 `deepseek` 4 处），
新目录里免费对话的文件 11-17 10:21 才第一次出现。

**修法**：启动早期（建 WebView2 之前，晚一步文件就被独占锁死）比对两个 UDF，目标 profile 还全新时
把 `Cookies(-journal)` / `Local Storage` / `IndexedDB` 整份抄过去，落 `legacy-import.txt` 只做一次；
目标已写过自己的 profile 则**一个字节都不碰**，只记 `skipped:`。

**决定记两笔**：① localStorage 是 LevelDB，文件级合并会坏，所以只有「整目录接管 / 不碰」两种，
不存在「合并」；② **这一份已经丢了的登录态救不回来**（目标 profile 从 11-08 就被主窗口用着），
只能重登一次 —— 不粉饰。另：两个 UDF 的 `Local State` 里 `os_crypt.encrypted_key` 实测完全相同，
所以 cookie 文件本身是能跨 profile 解的，卡住的只有 LevelDB。

`npm run check:rust` 干净；`npm run test:rust -- legacy_webview_profile` → 7/7。

---

## 11:0x T-359 / T-360 终端选项卡：红点取代 toast，顺带修掉「两条同名 tab」

老大 10:30 说的是「进一个终止的终端会弹窗，我不想看弹窗，标题上的图标变红就行」。改完去 dev 里验，
验的过程里翻 `tabs` 翻出个更硬的问题（T-360），两条一锅收。

### T-359：toast → 红点

- `LocalTerminal.tsx` 的 `reportDeadSession()` 不再 `toast.error`，改成 `markTabDead(terminalId)`；全仓唯一那条
  「这个终端会话已经结束」文案（`locales/{zh,en}/layout.json` 的 `terminal.sessionEnded`）一起删掉 —— 消费者没了，留着就是死文案。
- `terminal-tab-lifecycle.ts` 新增 `isTerminalTerminated({status, dead})`；`BottomTerminalDock` 的状态点走它，终止 ⇒ `bg-red-500`。
- 为什么不直接把 `status` 写成 `error`：停靠栏对 `status !== 'running'` 渲染的是「已结束」占位符，xterm 会卸载，
  死之前那屏输出就看不见了。`dead` 是独立位（「我们确实往死管道里写过」），和 `status`（「host 明确报过退出码」）分开记。

### T-360：一个会话两条同 id 的 tab

`createTab` 是 `await invoke('terminal:create')`，而 host 早在回包之前就推 `terminal:created`；`_onCreated`
见 id 不认识，先按 `local-agent` 加了一条，回包后 `createTab` 又 push 一条 `local`。**两条同 id**。

真机上看到的后果不是「多一个 tab」这么轻：退出事件到了，`_onExit` 用 `find` 取**第一条**（`local-agent`）判
「退出即关」，`removeTabAndPickActive` 按 id 过滤 ⇒ 用户自己那条 `local` 一起没了；紧接着停靠栏
`sessionTabs.length === 0` 的分支又补一个新空白终端。用户视角就是「我的终端被换了」。

改法只动两个函数、都抽进零依赖模块：`upsertTab`（同 id 就地替换，保住条上位置）与
`shouldCloseTabsOnExit`（**全部**是 `local-agent` 才删；混着 `local` 或空列表一律不删）。

### 验数

- `npm run test:terminal-tab-lifecycle` = **45 条**（判据 5 条 + T-360 新增 15 条）；`typecheck:web` / `typecheck:test` 干净。
- dev 真机（CDP 9334）：点「＋」→ `tabs` 只有一条且 `kind: 'local'`；`terminal:kill { id: 'term-…' }` 之后
  tab **保留**、`status: 'error'`、状态点实测 `oklch(0.637 0.237 25.331)`（red-500）、`[data-sonner-toast]` 恒 0、
  没有冒出新终端。

### 这一轮踩的两个坑（记下来，下次省三分钟）

1. **读 dev 的 store 要用带 `?t=…` 的真实模块 URL**：`import('/src/stores/terminal-store.ts')` 和页面用的
   `…?t=1794884132858` 是两个模块实例，读出来是空数组 —— 我为此白等了三分钟，还以为修坏了。
2. **`terminal:kill` 的 `id` 是 tab id（`term-…`），不是 store 上的 `sessionId`**：传错会一直回
   `{ error: 'Terminal not found' }`，看起来就像「会话早死了」。

---

## 10:12 T-357 / T-358 落地：条目图标 + `shell:AppsFolder` 枚举，dev 真机实证

两条一锅做完，因为它们动的是同一段链条（索引 → JSON → 渲染）。

**T-357（图标）**：`launcher/icons.rs` 拆出按尺寸取图标的路，`launcher:search` / `get-recent` 统一走 `to_json_list_with_icons`；`syscmd:` 与 `shell:AppsFolder\` 两种目标不取（前者是命令不是文件，后者 `SHGetFileInfoW` 解析不了命名空间路径）。顺手删掉了没人再调的 `to_json_list` —— 它一直是 `dead_code` 警告，编译不干净。

**T-358（UWP）**：新增 `launcher/index/uwp.rs`，PowerShell 枚举 `shell:AppsFolder` → **落 UTF-8 文件**（不读管道，主仓就是栽在 GBK 上两轮）→ Rust 读字节解析 → 24h 文件缓存 `uwp-apps.json`。合并顺序插在快捷方式之后、`syscmd:` 之前；`shell:` 目标在 `launch()` 里走 `explorer.exe`，在 `launch_target_exists` 里算存在（否则历史里的 UWP 条目会被当死项抹掉）。

真机（dev 壳 + CDP 直调 `launcher:search`）结果：

- 枚举 **108 条**，缓存落在 `~/.wishful-work-dev/uwp-apps.json`；
- 「便笺」「bianjian」「计算器」「jisuanqi」「截图工具」「jietu」全部命中，路径是 `shell:AppsFolder\...`；
- `launcher:launch` 真拉起计算器（`CalculatorApp` 进程出现，验完已关）；再搜「计算器」带 `*` 历史标并排最前；
- 「微信」两条都带真实图标，「显示设置」仍是首字母方块（按设计）。

**真机才暴露的一个缺口**：AppsFolder 里还摆着大批桌面应用，连卸载器都在，路径是**已知文件夹 GUID 相对路径**（`{6D809377-...}\Tencent\Weixin\Uninstall.exe`）
—— 既判不出存在，也打不开，搜出来点一下只会弹「目标不存在」。已在解析层加 `is_launchable` 过滤（`shell:` 放行，其余要求文件真存在），复测「卸载微信」从 2 条变 0 条、「微信」从 4 条变 2 条。

判据与边界写进两张需求单的新章节。`cargo test` 540 通过、无警告。

---

## 09:55 T-357 / T-358 快速搜索缺两样：条目图标、Windows 内置应用

老大 09:51：「搜索的项没有图片，以及需要搜索系统内置的功能这些，具体可以去查看历史的需求登记」。去翻历史，两条都能找到当时的登记：

- **T-357（图标）**：T-175 §8 明确写过「首字母占位先上，图标留后续」—— 不是坏了，是当时推后。链路断在最后一段：`launcher/main.tsx:299` 的 `iconDataUrl` 读取与 `:302` 的回消都在，而后端 `index/entry.rs:44` `to_json` 从来不填这个字段。
- **T-358（UWP）**：T-175 §8、`launcher/index/mod.rs:25` 当年判「不做」，理由写的是「UWP 应用在开始菜单里几乎都有 `.lnk` 代理」。**对上便签这类就不成立**——主仓 `iter-17` §8 就是为此做的，还踩出两个坑（`GetDetailsOf($item,2)` 为空要退第 0 列、管道输出实际是 GBK）。

两张单已登记并写清修法与不做的边界。T-358 明确把 UWP 图标挡在外面：先让它能搜到、能启动，图标那半要 `IShellItemImageFactory`，主仓为此写了内联 C# 还踩了 alpha 黑底两轮。

---

## 09:52 T-338 真机通过，但上一版根因是错的

老大 09:45 「还是只录入了一个空格」—— 上一版把根因定在「`start_capture` 释放了 `Alt` 却未记入集合」，那个洞是真的，但**不负责这个现象**：老大的动作是「点修改 → 再按 `Alt+空格`」，这个顺序下 `preheld` 本来就是空的。

真根因：`WH_KEYBOARD_LL` 对修饰键报的是**左右键版**（左 Alt = `0xA4`），而我们 `is_modifier` 只认通用码 `0x12`。于是按 `Alt` 那一下被当成主键收了尾：录出 `vk164`（渲染层按 `/\+vk\d+$/` 丢掉）、捕获模式当场关掉，紧接着的 `Space` 落到页面级兜底 —— 而系统层从没看到过 Alt（DOWN 被吞），`event.altKey` 自然是 false ⇒ 只有 `Space`。四个现象全对上：不弹菜单、只录到空格、首下无反应、一次就退出捕获。

修法：`normalize_modifier()` 把 `0xA0~0xA5` 折成通用码，`is_modifier` / 捕获入集合 / UP 划掉三处都折；`preheld_modifiers` 改成「通用码 + 左右键版都探」。另在 `shortcuts.rs` 落一行 `[shortcut] 捕获结果：…` —— 这件事连着两轮只能靠老大口述现象，先把事实存下来。

真机：`logs/2026-11-17.log:117` `捕获结果：Alt+Space（cancel=false）`，老大 09:51 「快捷键已经可以了」。

---



裁定按 A（用户 09:25）。新增 `src/tauri/src/workbuddy_checkin.rs`（455 行）+ `workbuddy_checkin/tests.rs`（125 行，体量门禁所以拆开，同 `cron/` 惯例）：

- **口径照搬 2026-10-23**：北京 08:00 后按日期错开 1~10 分钟、一天一次、失败不重试、先续期再签到、状态落 `workbuddy-checkin.json` 的 `lastAttemptDate`；
- 首跳立即执行（等价原 `whenReady` 后先判一次），之后每分钟一跳；
- 挂载点 `boot_services.rs`，与其它后台循环同处；
- provider 读取复用 `bridge::{read_provider_store, provider_file, read_provider_file}` —— **不走 `write_provider_store`**，那是整库重写，会跟渲染层抢写。

两处刻意与原文不同：状态写盘走**临时文件 + rename**（半截文件会让「今天签过没」永远判错）；**落盘失败就不请求**（原实现写失败仍会请求，等于每分钟重打一遍）。

顺带修掉原仓 `review_report.md` 第 48 条点名过的那个真缺陷：`ProviderAuthPanel.tsx` 的开关原来把整个 `oauth` 回写，会用旧 token 覆盖后台刚续期的新 token（用户被动掉登录）；现在改成从 store 取最新 provider 再合并。

验证：`cargo test t356_` 11/11、`ci:checks` 84/84（含 `test:rust`）、`npm test` 127/127（带 C#）。

**真机（dev 壳，09:37 启）**：`logs/2026-11-17.log:15` 出现 `[workbuddy-checkin] 调度器已安装`，+120s 无崩溃。判据 1「不触发」实测成立 —— dev 里 `provider-workbuddy.json` 只有 `builtinId` 没有 token，所以一个请求都不发（日志里没有任何签到行）。另外顺手验了升级路径：那个目录里还躺着 Electron 时代的 `workbuddy-checkin.json`（`lastAttemptDate: 2026-11-04`），新代码读得动，不会因为换壳重签一次。真发请求（判据 2/3/4）要等 dev 里登录一个 workbuddy 账号再观察 —— 纯函数层已由 11 条断言覆盖。

---

## 09:07 T-356 workbuddy 自动签到：不是没做，是「换壳时被整棵删掉」

用户报「自动签到没生效」，并指出主仓早有此功能。考古结果：

- 原文件 `src/main/lib/workbuddy-checkin-scheduler.ts`（~300 行）由 `bbd99db`（重建仓库，含主仓全量源码）带入；
- **`95eca6b`「T-170/T-171: Electron 连根拔除」把整个 `src/main/` 删掉，调度器随之消失**；
- `e50ad9c`（T-298）还原授权链时只还原了渲染端起那 8 个文件，主进程那半漏了；
- 于是现在：UI 开关在（还默认显示为开）、签到接口在、语言包文案「应用运行时每天自动领一次」也在，**就没人执行**。

口径 2026-10-23 已定（原文注释照录）：北京 08:00 后触发 + 按日期做种随机错开 1~10 分钟；一天一次；**失败不重试**；启动即判一次 + 每分钟 tick；**先续期再签到**（token 小时级，整夜挂着 8:00 必 401）；状态落 `workbuddy-checkin.json` 的 `lastAttemptDate`；先落盘再请求。

所以我第一版写的「三个待裁定点」是伪问题 —— 真正要裁的只有**落点**：推荐 **A. Rust 壳内**（provider 数据本就归 `bridge/provider_store.rs`，签到要回写续期后的 token，唯一权威副本在 Rust，放 Node 侧等于再造一个写者），而不是搬回 sidecar。

附带抓到一个真缺陷：原仓 `review_report.md` 第 48 条警告的「整块回写 `oauth` 会用旧 token 覆盖新 token、用户被动掉登录」，在我们 `ProviderAuthPanel.tsx:286` **一字不差地还在**。现在没后台续期所以看不出来，补上续期那天就会真的掉登录。

同时把「**dev 壳就是真机**」写进 plan.md 与 `manual-verification.md`：A~F 节先起 dev 验，只有 G 节（安装器）必须用正式包。

---

---

## 09:15 T-355 T-344 那道兜底遇到 CRLF 的 `oldText` 完全失效

`TrailingSpaceMatch.FindUnique(foldedContent, oldString, …)` 收到两样**不在同一坐标系**的东西：
`foldedContent` 已被 `Fold` 剥掉 `\r`，而 `oldString` 是模型原样给的。

`TrimEnd` 只剥 `' '` 和 `'\t'`，不剥 `'\r'` —— oldText 走 CRLF 时每行都比折叠后的内容多
一个 `\r`，整行比较恒不相等，T-344 那道兜底一次都命不中，报的还是
`String to replace not found in file.`。

而**同一层的剥行号兜底**（`FileEditTool.cs:229`）是先把候选折叠再比的
（`LineEndingAware.Fold(candidate.Text, out _)`）—— 两条兜底坐标系不一致，就是成因。

修法：`TrimEnd` 把 `'\r'` 一起剥。`\r` 在折叠视图里不可能属于内容，不会吃掉真实差异
（`#t355-3` 缩进错了仍报错、`#t355-4` 不唯一仍说 not unique）。

### 验证

- `FileRevision regression checks passed: 259`（249 + `T355Suites.cs` 10 条；修前 `#t355-1` 红）
- T-344 既有 19 条一条没退化
- `npm test` 127/127；`npm run ci:checks` 84/84

真机待下个包。

## 08:50 T-354 `Bash` 的 `cwd` 不存在时静默换目录

`ShellExecuteTool.Helpers.cs` 原第 25 行把 `Directory.Exists` 当**过滤条件**用：

```csharp
if (!string.IsNullOrWhiteSpace(cwd) && Directory.Exists(cwd))
```

cwd 打错一个字母 ⇒ 跳过整个分支 ⇒ 落到会话工作目录 ⇒ 再落到用户主目录，
中间一句提示都没。实测：`Bash(command:"echo hi", cwd:"<不存在>")` 回 `IsError=False`，
`cwd` 变成了会话目录，**命令真的在那里跑了**。

这直接违反 `PathBoundary` 类注释里那句「越界就显式失败，**绝不静默回退**到工作目录
（那样用户会以为跑成功了）」。越界那条守住了，存在性这条漏了 —— 而它更容易踩：
越界要主动配错沙箱，cwd 打错字每天都在发生。

修法：`ResolveCwd` 返回 `(string Cwd, string? Error)`，显式 cwd 不存在直接失败并点名路径，
`ExecuteAsync` 在起进程前拦住。

顺带确认（没改）：越界 cwd 抛 `PathSandboxViolationException`，由 `ToolDispatchRouter:579`
原样交给模型 —— 这本来就对，`#t354-6` 把它锁住了，防「修存在性时把越界也改成回 ToolResult」。

### 验证

- `FileRevision regression checks passed: 249`（243 + `T354Suites.cs` 6 条；修前 `#t354-1` 红）
- `npm test` 127/127；`npm run ci:checks` 84/84

真机待下个包。

## 08:20 T-353 记忆工具的参数边界静默

顺着 T-350 / T-351 那一族往记忆工具里查，schema 声明与实现不符两处：

**① `memory_search` 的 `limit`** —— schema 写着 `minimum:1, maximum:50`，实现只有
`var limit = GetInt(input, "limit", 10);`。`MemoryFtsService:38` 把 `limit <= 0` 直接判空，
于是 `limit: 0` 回的是 `No matching memory entries found.` —— 跟「真的没搜到」一字不差。
`limit: 500` 则被 clamp 到 50，一句不说。

修后：`<=0` 硬拒；`>50` 按 50 查并在结果首行写 `(limit clamped to 50; you asked for more)`。

**② `memory_update` 的 enum** —— `priority` / `status` 的 enum 一个都不查，照抄进库。
写进 `status='archived'` 之后，读侧两条路都不认识它：
`MemoryFtsService:53` 默认过滤 `status IN ('active','warm')`（搜不到）、
`MemoryRecallService:203` `hit.Status=="active"?1.0:WarmScoreWeight`（降权）；
而回执说 `updated successfully`。`content: ""` 同族：判据是 `content is not null`，空串判真，清空条目。

顺带修一个拼写分裂：`memory_append(priority:"p1")` 写 `lasting`，`memory_update(priority:"p1")`
写 `p1` —— 同一张表两种写法，读侧 `_ => Standard` 把 `p1` 兜成 standard，优先级悄悄掉了。

校验排在 `var id = GetLong(...)` 与 `DbClient.GetClient()` **之前**，因此整组测试一次不碰真库。

### 验证

- `FileRevision regression checks passed: 243`（231 + `T353Suites.cs` 12 条；修前 `#t353-1` 红）
- 其中 `#t353-8/9` 是反向判据：只测拒绝挡不住一个把合法值也拒了的实现
- `npm test` 127/127；`npm run ci:checks` 84/84

真机待下个包。

## 01:05 T-352 Grep / Glob 的自限按字符、总闸按字节

查工具输出总闸时发现两个上限不同单位：

| 层 | 常量 | 单位 | 值 |
|---|---|---|---|
| `GrepTool` | `MaxResultChars` | **字符** | 64K |
| `ToolCallProcessor` | `MaxToolOutputBytes` | **字节** | 32K |

中文一格 3 字节 ⇒ 32K 字符 = 96KB 字节。Grep 认为「没超」，总闸却从中间砍一刀，
而且 Grep 那句 `truncated …` 根本不会出现 —— 模型看到的是一份**看起来完整**的结果。
实测：400 行中文密集匹配，Grep 吐出 **103891 字节**。

改成字节口径，阈值压到 28KB（低于 32KB 总闸，留 4KB 给提示）：103891 → **28611 字节**。

### 一并确认但没动

`IsRetrievalTool` 只认 `Read`，注释却说「检索类工具永远内联截断」。Grep/Glob/LS 自限之后
够不着 32KB 总闸，目前只是理论缺口；动它要改 spill 行为，超出本单边界。

### 验证

- `FileRevision regression checks passed: 231`（227 + `T352Suites.cs` 4 条；修前 `#t352-2` 红）

真机待下个包。

## 00:50 T-351 `LS` 对空目录回空字符串

沿「沉默」这条线扫到 `LS`：空目录 ⇒ `builder` 空 ⇒ `ToolResult("")`。模型分不清「目录是空的」和「输出被吞了」。

顺带一处文案：`showing first 100 entries` 是假的 —— `entries` 是边枚举边累加，到 100 就 break，
之后才 `Sort`，所以不是字典序前 100。改成 `100 entries shown; the directory has more`。

### 验证

- `FileRevision regression checks passed: 227`（220 + `T351Suites.cs` 7 条）

真机待下个包。

## 00:35 T-350 Grep / Glob 把「一次都没搜」说成「没有匹配」

T-348 收口后顺着「静默截断」这条线查搜索工具，五处同上毛病：

| 位置 | 现状 | 修后 |
|---|---|---|
| Grep `limit=0` | `results.Count(0) >= 0` 第一次循环就 break ⇒ **`No matches found.`** | 报错 |
| Grep `limit=-3` | 同上 | 报错 |
| Grep `context_lines=-1` | `contextStart=i+1 > contextEnd=i-1` ⇒ 匹配行变空串 ⇒ 输出空行 | 报错 |
| Grep 64KB 上陉 | 只 break 内层 ⇒ 继续扫剩下的文件 + 零提示 | 外层也停 + 尾部明说 |
| Glob `limit` 默认 100 | 超过就 break，**一句提示都没有**；`limit=0` ⇒ `No files found` | `limit<1` 报错 + 截断明说 |

`limit=0` 那条最疼：模型会拿着「No matches found.」断言「代码里没有这个东西」—— 它根本没搜。

口径与 T-349 一致：错参硬拒，不静默夹取。`#t350-8` / `#t350-12` 反向锁住「未截断不许加噪音」
与既有 `file_pattern` 解释文案。

### 验证

- `FileRevision regression checks passed: 220`（208 + `T350Suites.cs` 12 条）

真机待下个包。

## 00:10 T-349 `edits[]` 与 `old_string` 同时给出时静默只认一个

T-334 把「行号 × 内容寻址」的互斥做成了硬拒，但另一半漏了：`ReadEdits` 只读 `edits[]`，
`old_string`/`new_string`/`replace_all` 被**悄悄丢掉**，回执仍是 `success:true`。
模型合理地以为两处都改了，实际有一处一个字节没动 —— 这类「静默甩掉参数」比报错难看得多。

修法与行号那条路一致：同时出现就硬拒、零副作用、文案点明二选一。

### 验证

- `FileRevision regression checks passed: 208`（196 + `T349Suites.cs` 12 条；修前 `#t349-1` 红）
- `#t349-4/5` 反向锁死：只给 `edits` 必须正常，不许把批量路径弄废（T-305 `#batch1` 的教训）

真机待下个包。

## 23:55 T-348 Read 截断/越界/空文件一律不说实话

查 `Read` 的边界，之前没人碰过。一个 5000 行的文件，`limit` 默认 2000，读完就 break，
尾部只有 `[revision: …]` —— **没有一句话说还有 3000 行**。模型看到的就是「2000 行 + revision」，
它会合理地以为文件就这么长。`offset` 超出末尾时更糟：输出只剩 revision 行，看起来像空文件。

三种情形，三种沉默：

| 情形 | 修前 | 修后 |
|---|---|---|
| 5000 行、默认读 | 2000 行，无提示 | `[showing lines 1-2000 of 5000; continue with offset=2001]` |
| `offset=999` 于 3 行文件 | 只剩 revision | 错误：`the file has 3 line(s). Nothing was read.` |
| 空文件 | 只剩 revision | `[empty file]` |

`[revision: …]` 仍固定最后一行（T-305 的契约），只在它前面多一行说明。
截断时才把剩下的行数数完 —— 小文件一次额外读都没有，`#t348-9` 反向锁死「读完不许加噪音」。

连带：`FileReadTool.cs` 525 行超门禁，按 `FileEditTool` 的既有做法拆 partial，
图像/视频分支搬到 `FileReadTool.Media.cs`（主体 269 / 媒体 227）。

### 验证

- `FileRevision regression checks passed: 196`（185 + `T348Suites.cs` 11 条；修前 `#t348-3` 红）

真机待下个包。

## 23:40 T-347 回执里的 `revision` 与落盘字节对不上

自查出来的，不是谁报的。顺着「BOM 一直是坑」这条线，把 `FileEditTool` 的 CAS 基准和回执
分别看了一遍 —— 两边不是同一个 hash：

| 位置 | 算的是什么 | 含 BOM |
|---|---|---|
| Read / CAS 基准 | 磁盘原始字节 | 含 |
| Edit 四处回执 | `GetBytes(内存里的字符串)` | **不含** |
| `WriteOnceAsync` | `.ps1/.bat/.cmd` 把 BOM **写回去**（T-334 的裁定） | 写回 |

于是 `.ps1` 改一次之后，回执给的 revision 已经错了 3 个字节。模型拿它去改第二处，
必报 `REVISION_CONFLICT`，而文案说的是「文件在你读之后被改过」—— **它没有被任何人改过**。
这正是「oldText 老是失败」的同胞兄弟：报错说得头头是道，原因却是另一码事。

顺手还发现 `Write` 的成功回执里**压根没有 revision**，模型想连写两处只能再 Read 一次整文件。

### 修法

`ToolHelpers.ReadBackRevisionAsync`：写完**回读磁盘字节**再算 hash，全项目只有一个口径。
`FileEditTool` 四条落盘路径（行号寻址 / 批量 / 行尾空白兜底 / 老三参数）全换成
`WriteAndReadBackRevisionAsync`；`FileWriteTool` 回执补 `"revision"`。

白名单本身没动 —— `.ps1/.bat/.cmd` 保留 BOM 是 T-334 的裁定（PS 5.1 不看 BOM 就按 ANSI 解，带中文的脚本会乱）。

### 验证

- `FileRevision regression checks passed: 185`（169 + `T347Suites.cs` 16 条；修前 `#t347-5` 红）
- 判据 6 是痛感本体：拿上一次回执 revision 连改第二处，不许冲突

真机待下个包。

## 23:10 T-346 提示符行里的假提示符 `>$>`

T-345 把哨兵剥干净了，dev 那句「**还带个 `$>` 残渣**」还在。拿他给的逐字样本一测就到手：

```
PS D:\claw\wishful-work>$> echo wc-reuse-A wc-reuse-A
                      ↑ 假定符
```

T-339 的残影判据要求「`$…>` 紧贴包装字面量」，而这里残影后面跟的是**用户命令**，
两条分支都够不着 —— 同一个 PSReadLine 重绘，换了个位置落地。

### 边界定在「不误删」

第一版想写「行里任意 `>$> `」。否决：用户输出里 `a > b $> c` 会中枪，
T-340 刚为「动用户输出」出过事。改成要求行首是 `PS …>` 之后才剥：

```ts
.replace(/^(PS [^\r\n]*?>)\$[A-Za-z]{0,3}> /gm, '$1')
```

代价是自定义提示符不带 `PS ` 时不剥 —— **宁可不剥，也不误删**。

### 明确没做

`echo wc-reuse-A wc-reuse-A` 这种「同一行被重绘画两遍」不去重：分辨不出哪个是用户真敲的，删一个就是猜。

### 验证

- `terminal sentinel checks passed: 47`（新增判据⑧ 5 条，含两条反向用例）
- `npm test` **127/127**；`ci:checks` **84/84**

真机待下个包。

## 22:35 T-345 回显带 `$> ` 残影时，整个包装段漏给模型

dev 报的「第二次 `start` 漏出 `__WC_DONE_<token>__`，还带个 `$>` 残渣」。
没等真机 —— 构造那个形态直接喴给 `stripSentinel`，四种形态一测就定了：

| 形态 | 结果 |
|---|---|
| 残影 + 残缺尾巴 | **LEAK** |
| 残影 + **完整**尾巴 | **LEAK** |
| 无残影 + 残缺尾巴 | ok |
| 行中残影 | **LEAK** |

⇒ 决定因素不是尾巴残不残缺，而是回显里有没有 `$> `。这也解释了「连跑三次都复现」：
残影不是偶发，T-339 已把成因写清楚了（PSReadLine 先画 `$`、再退回去重画 `>`），
而第二次 `start` 是往已有 shell 里叉缝重敲，撞在重绘中间的机率最高。

### 根因就一行

残影前缀 `(?:\$[A-Za-z]{0,3}>\s*)?` 只加在分支 A（`$global:LASTEXITCODE` 那支），
分支 B（`Write-Output ("__WC_DONE_…` 尾段）的起点只有 `(?:\s*|;\s*)` ——
残影一到行首，分支 B 的字面量就对不齐，两支全不命中。

### 第一版把我自己打红了

改成「三选一锚定起点」→ `test:terminal-sentinel` ①（PowerShell 回显）立刻红：
那个 `\s*` 独占一支是故意宽松的（真机残缺时包装段可能从任意一截开始），被我收窄成了锚行首。
最终只把残影挂到原起点之后，分支 A 一字未动。

### 验证

- `terminal sentinel checks passed: 42`（新增判据⑦ 5 条，含「残影 + 完整尾巴」这条反向钉住原因）
- `npm test` **127/127**；`ci:checks` **84/84**；`terminal-sentinel.ts` 202 行

真机待下个包。

## 21:05 T-344 `oldText` 只差行尾空白就整体 miss，这个真修了

用户问的是「oldText 修改还是频繁报错么」。不猜 —— 拿工具本身试，两次就试出来了。

### 真机形态

磁盘上 `    spaced line␣␣␣`，`oldText` 写 `    spaced line`：

```
Closest line in the file:     spaced line
Your old_text starts with:     spaced line
```

差异在那三个空格上，而三条信息里谁也看不见它。模型只能整段重抄，结果一样。

同一轮还试出反方向的暗坑：缩进少写两格（6 vs 8）**竟然“成功”**了 ——
匹配是纯子串，`        indented eight` 包含 `      indented eight`，替换后变成 10 个空格。
所以同一个错误有两副面孔：有时报错，有时静默改坏。

### 改法

锚定式兜底，排在精确匹配与剥行号之后：

```
精确 → 剥行号（T-335）→ 只差行尾空白（本单）→ 才报错
```

刻意窄：只对「整行对整行」生效，只忽略行尾 ` ` / `\t`，**行首空白照旧参与比较**
（缩进是有意义的，T-341 靠它定位）；命中不唯一就报错不猜；回执带
`matchedIgnoringTrailingWhitespace` 留痕。区间内**没变的行保留磁盘原样字节** ——
否则改一个字符会把整段的行尾空格都标成 diff。

### 两条路一起改

`edits` 数组与老三参数 `old_string` 两条路都接上了（T-335 判据 7 就是这个意思）。

### 被 500 行门禁拦住

`FileEditTool.cs` 到 544 行，按文件里本来就有的分界（单条 / 批量）拆成
`FileEditTool.cs` 324 + `FileEditTool.Batch.cs` 235。

### 验证

- `FileRevision regression checks passed: 167`（原 151 + 新 16）
- `#t341-4b` 的期望值**故意翻掉**并在原地写了理由：以前钉「行尾空格不同 ⇒ 不匹配」，
  现在钉「能改 + 回执有标记」。诊断能力没删，宽松命中不唯一时还要靠它把那几个空格显形。
- `npm test` **127/127**；`npm run ci:checks` **84/84**

### 没做

不放宽缩进（不试「剥前导空白再比」）—— 缩进承载结构，猜错比报错危险；
宽松匹配 + `replace_all` 直接拒绝（否则会静默少改）。
真机未复测：跑着的 2.0.1 不含本单。

## 20:10 T-343 宿主报上来的 `reused`，在最后一跳被抹了

同一个 session 连发两次 `Terminal start` 跑同一条命令：宿主确实复用了同一个 `terminalId`，
也确实在回执里写了 `reused` 和 `note` —— 但模型看到的 JSON 里没有 `reused`。

### 这是第三次

| 单号 | 丢的字段 | 形状 |
|---|---|---|
| T-304 | `commandExitCode`、`commandRunning` | 读出来、打日志、`EncodeJsonObject` 里漏 `Write` |
| T-343 | `reused` | 同上，一字不差 |

不报错、不告警，模型少一个事实就自己猜。所以这次不「就地加一行」，而是把整个 start 投影
抽成 `public static string ProjectStartResult(JsonElement, string)`，拿真机回执钉测试。

### 为什么这个字段不能省

复用时的 `tail` 是「上次读到之后的新内容」—— 真机上第二轮 `tail` 里躺着**两轮**的输出、
两轮提示符、两次 echo。不给 `reused`，模型就会把上一轮的 `wc-reuse-A` 读成本轮的。

### 改了什么

- `AgentRuntimeTerminalExecutor.cs`：投影抽成 `ProjectStartResult`，无条件写 `reused`
  （true / false 都写，缺省会让模型去猜）；`commandExitCode` / `commandRunning` 一并收进同一个函数；
  `reused` 读取前移到 `terminalId` 空判之前（以前直接 return，连日志都没）。
- `terminal-reverse-handler.ts`：三条分支的 `note` 补上 tail 边界（复用 / 被打断两条明说
  「tail 可能以上一轮输出开头」，在跑的那条说明「tail 是上次读之后的新内容」）。
- `tests/WishfulClaw.TerminalToolRegressionTests`：新增 `AssertStartProjectionKeepsEveryFieldTheHostSends()`，
  36 条断言，喂两份真机形状回执。

### 顺手被 500 行门禁拦下

T-342 加断言把 `ProtocolLeak/Program.cs` 涨到 **504 行**。按既有分界（原生形态 / DSML 形态）
拆出 `DsmlWrappedSuites.cs`，`Program.cs` 回到 385 行。拆完 `passed: 98`，一条没丢。

### 验证

- `Terminal tool regression checks passed (36 assertions)`
- `ProtocolLeak regression checks passed: 98`
- `npm test` **127/127**；`npm run ci:checks` **84/84**

### 没做

真机没复测 —— 跑着的 2.0.1 不含本单（T-340/341/342 也一样）。

## 19:15 T-342 跑了全量测试，拖出一个从 T-312 起就红着的套件

`npm test` 给的是 **126/127**。我用 `git stash` 在干净 HEAD 上复现，同样红 —— 与本轮无关。

```
ProtocolLeak / 参数值里的尖括号与换行原样保留
  expected: <echo "<a>"\nls -la>
  actual:   <echo "<a>"\r\nls -la>
```

### 根因（三件平凡的事叠在一起）

1. `core.autocrlf = true`，且 `.gitattributes` 只对 `*.sh` / `*.rs` / `deploy/**` 强制 LF
   ⇒ `.cs` 检出到 Windows 工作区是 **CRLF**；
2. C# raw string literal **不做行尾归一**，字面量里的换行就是 `\r\n`；
3. 期望值写死 `"\n"`。

任何 Windows 检出都会红，与提交者无关。

### 为什么一直没人看见

`scripts/ci-checks.mjs:14` 写着：C# 侧不进这里（要 .NET 11 预览版 SDK）。
所以 84 项门禁**不包含**这 127 个套件，只有主动 `npm test` 才看得见；而它本来就是红的，看的人就少了。

**红灯 + 没人跑 = 等于没有这些测试。** 这句写进了单据 §三。

### 修法（只动 `tests/`，产品代码零改动）

- `Lf()` 只用于断言比对，并在注释里明写「不要在解析器里做归一」；
- 两处换行断言两侧都过 `Lf()`；
- 新增一条用例钉住**现状**：输入 `a\r\nb`，断言参数值原样是 `a\r\nb` ——
  防下次有人「顺手」把它改成归一，那会改到工具真实收到的命令行。

```
ProtocolLeak checks passed: 98     （原 97）
npm test：127/127 通过              （原 126/127）
```

### 刻意不做

不把 C# 塞进 `ci:checks`。耗时与 SDK 依赖先得量，不能顺手加 —— 但这件事本身该有人算。

---

## 18:45 T-341 编辑工具 miss 时说不清差在哪 —— 只比首行，而首行恰好是对的

老大反复说过「oldText 修改频繁报错」。T-334/T-335 修的是**能不能匹配**，
这单修的是「匹配不上之后**说不说得清差在哪**」—— 两件事，后者一直被当成了前者。

### 现象（真机逐字）

文件：

```
line one
    indented four
        indented eight
tail
```

拿「第二行缩进少两格」的 oldText 去改，回的是：

```
Closest line in the file:     indented four
Your old_text starts with:     indented four
```

**两条一模一样。** 一条说「文件里最接近的行」，一条说「你的开头」——
而多行失配时首行往往**就是对的**（模型从 Read 抄下来，头一行抄对、后面缩进抄错），
于是报错信息量为零。真正的差异在第二行（8 空格 vs 6 空格），压根没提。

### 改法

`LineNumberPrefix.DescribeMiss` 不再只看首行：

1. 首行在文件里**落点**（宽松：TrimEnd 相等）；
2. 从落点**逐行往下严格比**，取走得最远的那个候选；
3. 报**第一个分歧行**：文件行号 + 你那行号 + 两行并排 + 空白可视化（空格→`·`、Tab→`→`）；
4. 只差空白时直说「the only difference is whitespace」；
5. oldText 比文件长 ⇒ 「文件先到头，你第 N 行没有对应」。

首行就落不到点时才退回旧的 `ClosestLine` —— 那种情形下它**是有用的**，不许退化。

### 第二处：文案跑题

原来两条分支的句子**都**在念「别抄行号」。可这一例 `lookedStripped = false`（既无行号也无 Tab），
真实原因是缩进。现在只有**真抄了行号**才说那套。

### 验证

新增 `tests/WishfulClaw.FileRevisionRegressionTests/T341Suites.cs`（13 条，判据 1/1b/2/3/3b/4/4b/5/6）：

```
FileRevision regression checks passed: 151        （原 138）
```

真实工具输出（走公开入口 `FileEditTool`，跟模型看到的一字不差）：

```
Your old_text was not found.
The first line matches the file, but the next one does not (file line 3, your line 2):
  file : ········indented eight
  yours: ······indented eight
  (the only difference is whitespace — count the leading spaces/Tabs)
  (· is a space, → is a Tab)
```

### 刻意不做

不做模糊匹配 —— 诊断能说清差异之后，下一步是「人改对」，不是「工具猜」。
改错地方比报错危险得多（T-334 §六 的裁定继续有效）。匹配行为一个字节没改。

### 顺带发现（未修，已另开 T-342）

`npm test` 里 **ProtocolLeak 套件是红的，而且在干净 HEAD 上也红**（我用 `git stash` 验过）：
期望写死 `\n`，而 `.cs` 在 Windows 检出是 CRLF，raw 字符串拿到的是 `\r\n`。
从 T-312 起就红，因为 `ci:checks` 按设计不含 C# 侧。

---

## 18:35 T-340 常驻终端削掉了用户输出的行尾空格

`stripSentinel` 收尾那句 `/[ \t]+$/gm` 没有范围：只要文本里出现过**一处**哨兵，
整段就都会过它，于是用户输出的行尾空格全被削平。

### 为什么伤人

| 场景 | 靠什么 | 被削之后 |
|---|---|---|
| `git diff` | 行尾空格是**真实变更** | 变更消失，看着像没改 |
| Markdown | 行尾两空格 = 硬换行 | 硬换行变软 |
| 对齐表格 / 日志列 | 靠空格撑列 | 列塌掉 |

对模型更糟：它读到的是**被悄悄改过**的事实，而没有任何标记说明改过。

### 为什么以前没发现

判据④「不含哨兵的普通输出一个字节不动」确实有，也确实绿 —— 但它的输入**没有哨兵**，
走的是早返回。**从来没在「有哨兵」的前提下验过，是假通过。** 已补 `④b` 三条。

### 改法

1. 删掉 `/[ \t]+$/gm`；
2. 哨兵**独占一行**时连行尾换行一起删（不留下空行）—— 必须先于 `SENTINEL_PATTERN` 跑；
3. 收尾只压**纯空白行**（`^[ \t]+$`），不咸任何有内容的行。

### 验证

```
terminal sentinel checks passed: 37            （原 32）
真机 t340-real-probe：三行行尾空格全保留，哨兵行不留空行
T-336 复测：漏出 0/6（未回退）
ci:checks：84/84
```

### 一条如实记录

行尾 **Tab** 我没验成：raw 流里就已经是 `tabbed\r\n`，控制台宿主把 Tab 当光标移动渲染，
根本不吐字节。层外，不在本单范围。

---

## 18:20 T-339 `$>` 残渣 —— T-336 没做完的那一半，而且前提就错了

先把错误前提推翻：我和 dev 都以为 `$>` 只在**二次 `start`** 出现。
真实 pty 按 40/60/80/100/120 五种列宽各跑一遍，**首跑一样有**。
之前「首跑看着干净」是因为 `start` 返回的是**启动时**的 tail，那时命令还没回显完 ——
观察窗口错了，结论就跟着错。（这条写进了单据 §8.3，下次别再踩。）

### 原始字节（80 列）

```
<ESC>[93m$  <ESC>[?25l<ESC>[1;24H  > <ESC>[92m$global:LASTEXITCODE …
```

PSReadLine 是两遍画：先画出命令**头一个字符**（`$`），再把光标退回提示符处把 `>` 重画一遍，
最后从头整条重画。`toPlainText` 去掉转义序列后拼成 `$> $global:…`。
正则从完整字面量处才匹配得上，留下的正好是 `$> ` 那四个字符。

列宽越窄，孤儿越长（40 列是 `$g`），所以修法允许 0~3 个字母。

### 修法

分支 A 左侧加一段可选的重绘残影：`(?:\$[A-Za-z]{0,3}>\s*)?`，
而且**必须紧贴完整字面量**才成立 —— 用户输出撞不出这种形状。

测试 26 → 32 条。两条反证是为了防止「为了删残影把 `>` 当垃圾吃掉」：
`echo "a > b"` / `ls > out.txt` 一字不动，`$x> hello there` 也保留。

真机复测五档全部干净，`ci:checks` 84/84。

单据：[`requirements/T-339.md`](requirements/T-339.md)。

---

## 17:58 T-338 录 `Alt+Space` 只得到 `Space` —— 补上「记录」那一半

T-330 §12.3 当时预判的那个坑真的发生了：`start_capture` 为了把系统菜单模式掐掉，
会合成一发 KEYUP 把 `Alt` 放掉，紧接着又把 `CAPTURING_KEYS` 清空。
**释放做了，记录没做** —— 于是拼串时只看得见主键。

→ 修法只补缺的那一半：先算 `preheld_modifiers(is_pressed)`，再释放 `Alt`，
最后在 `clear()` **之后**把 `preheld` 补回集合。释放那半不动（T-330 实测有效）。

刻意没做的一件：只给 `Alt` 补合成 UP —— `Ctrl`/`Shift`/`Win` 按下漏出去不会进菜单模式，
多补一发 UP 属于改变原本正常的手感。这三类只记录、不释放。

这段逻辑**固定错过两次**（T-330 的初版与第二版），所以这次把「哪些键算进集合」
抽成 `shortcut_keys::preheld_modifiers`，带 3 条单测：
其中一条直接钉主判据的纯逻辑 —— `Alt` 在集合里才拼得出 `Alt+Space`，
不在就只能是 `Space`（就是把 T-338 的现象写成断言）。

`cargo check` 无警告，`ci:checks` 84/84。判据 1/3/6 要真人按键，标的是「已修（待真机）」。

单据：[`requirements/T-338.md`](requirements/T-338.md)。

---

## 17:45 T-336 常驻终端漏出 `__WC_DONE_` 残渣 —— 修好了

先说结果：真实 40 列 pty 连跑 6 轮，**漏出从 4/6 降到 0/6**，用户命令本体（`echo hi`、
`npm run build`）完整保留，`ci:checks` 84/84。

### 根因不是我原本以为的那个

原以为只是「尾巴被折行截断」。落盘原始字节后看码点才发现主因：**字面量本身被折开了，
而且断点字符重复出现** —— `Wri` + 换行 + `ite-Output`（`87,114,105,10,105,116,101`，`i` 前后各一次）。
逐字匹配的 `ECHO_WRAPPER_PATTERN` 遇到这个就完全失手；只放宽尾巴一点用也没有。

### 五轮才修对，错在我自己的测试样本

前三轮我把残渣「凭印象」手写成 `Wri` + 换行 + `te-Output`（少了一个 `i`），
于是正则过了、真机不过。后来改成先把缓冲落盘成 JSON，再把**原文拷进测试**，
一跑就红，一改就对。这个教训写进了单据 §7.3。

### 改法

- 新增 `loosely()`：每个字面字符后允许「空白 + 该字符重复一次」——同时治折行和重绘重复；
- `ECHO_WRAPPER_PATTERN` 不再用「固定前缀链」，改为**以 `__WC_DONE_<token>__` 为唯一锥点**，
  左侧各碎片全部可选（真机残片可能从 `$wcres` 半截开场）；
- 尾巴仍然只允许「12 个非换行非引号字符」，不参与判定。

还有一个自己造出来的 bug 值得记：`loosely` 第一版给空格也插 `\s*`，生成 `\s* \s*`
（要求两个空格），整条分支恒不命中。是靠真机样本才暴露的。

判据 5/6 已加进 `tests/terminal-sentinel/program.ts`（21 → 26 条），
其中一条专门钉「干净折行」（不重复字符）不能退化。

单据：[`requirements/T-336.md`](requirements/T-336.md)。
只剩「人眼：面板里不出现残渣」等你验收。

---

老大复测：不弹系统菜单了（T-330 的修法有效），但录制框里**只有 `Space`**，`Alt` 丢了。

这正是 T-330 §12.3 当时写下的风险，当时判断「不弹菜单了，说明 Alt 是进捕获之后才按的」—— **那个判断是错的**。真机复现的就是那一段：`start_capture` 为了掐菜单模式会合成一发 KEYUP 把 `Alt` 放掉（`shortcut_hook.rs:338-340`），紧跟着 `:351` 又把 `CAPTURING_KEYS` 清空 —— **释放了，却没把「用户按过 Alt」记下来**，拼串时自然没有它。

「不弹菜单 + 只录到空格」这个组合把问题锛死在拼串那一步，不是钩子没装上、也不是 IPC 车道错。

性质要说准：**这不是竞态，是必然**。只要点录入时 `Alt` 已按下就稳定复现，与快慢无关；影响面也是**任意一项**快捷键，不只快速搜索。

单据：[`requirements/T-338.md`](requirements/T-338.md)。未开始修，等推进到它再动。

---

## 17:1x 开工：先补 t3-iter-6 的收尾欠账

上一轮把本迭代的 plan 与 changelog 写好了，但**分支从未创建**，工作区停在 `dev/t3-iter-6`。查下来是三件欠账叠在一起：

| 项 | 文档写的 | 实际 |
|---|---|---|
| 分支 | `dev/t3-iter-7` | 不存在 |
| iter-6 收尾 | 「✅ 已收尾」 | 未合并 main（落后 57 个提交）、未打 tag |
| progress 文档 | — | `t3-iter-6.md` 仍写「🔧 进行中 / v1.0.8 待定」 |

按 AGENTS.md「新分支必须从最新 main 拆出」「禁止从旧分支拆分支」，直接切分支会让 iter-6 的全部成果无处可去。所以先收尾：merge `--no-ff` → tag `work-plugin-foundation-20261116` → 从 merge commit 切 `dev/t3-iter-7`。

选 merge 而不是快进、也不是从 HEAD 硬切，是因为 iter-6 已经出包验证（2.0.1 已装机确认版本号），它应该有一个可回滚的落点。

---

## 16:5x T-337 `--nsis-only` 打出「新版本号 + 旧代码」的包

老大装上 2.0.1 后说左侧面板版本号没变。查时间戳，是一次我自己的错误：

| 证据 | 时间 |
|---|---|
| `target/release/wishful-work.exe` | **11-13 15:34**（没重编） |
| `dist-renderer/` 前端产物 | **11-13 15:25**（没重建） |
| 安装器 | 11-16 16:35（只有它是新的） |

我跑的是 `--nsis-only`，它跳过前端与 cargo，把 11-13 的二进制和前端重新封装进一个叫 2.0.1 的壳里。前端版本号是构建时从 `package.json` bake 进去的（`app-version.ts`），前端不重建，改版本号等于没改。

**修法 A + C**：`--nsis-only` 打印醒目警告；`check-version.mjs` 加第五项 —— 核前端产物里 bake 的版本。这个第五项是本轮真正的收获：守卫原来只看源文件，不看「源文件有没有被编进产物」，所以那次门禁全绿却出了个旧代码包。

判据精确到编译形态 `="x.y.z",<id>={version:<id>}` + 紧邻的 `WishfulClaw`，因为粗匹配会撞上第三方库的版本（lucide `v0.563.0`、mermaid `v11.0.0`）。**第一版断言就是这么写错的，被自己的门禁抓出来。**

做了反证（`prove-version-guard.mjs`）：版本改成 `9.9.9` 门禁报红，还原后恢复绿。不敢只验「通过」——通过可能只是因为断言写空了。

顺带补了 AGENTS.md 要求但上一轮漏掉的 `package-lock.json` 两处（第 3、9 行）。用脚本改的（`bump-lock-version.mjs`），逐行校验只动这两行、CRLF 不变 —— 因为 PowerShell 的 `Set-Content` 会加 BOM，这次实测把 `package.json` 写成了带 BOM 的非法 JSON。

正确出包：`npm run build:tauri:bundle`，三处产物时间戳同为 16:48:00，前端 bake 的版本核到 `v2.0.1`。

---

从 t3-iter-6 收尾提交切出。这轮不接新功能，只收两类欠账：**八条「代码已改、只差真人按键」的验收**，和**一条时序相关的终端残渣泄漏**（T-336）。

第一条的规矩先立在这里：T-336 的归因来自 dev，**不采信即用**。它说残渣是「`__:$wcres")` 被重绘覆盖成 `__:$wcre>`」——这个形态必须亲眼看字节，因为修法完全取决于残渣长什么样：前缀还在可以放宽正则，整行被抹就得换思路。T-304 在同一片区域已经踩过「先猜后改」的亏。
