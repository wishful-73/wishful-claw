# 同步工作流：把上游改动带进本仓

> 一句话：**本仓不独立长出功能。** 功能在上游长，本仓只做三件事 —— 同步进来、去掉不能公开的、补上公开面自己的东西。
> 这是单向流，不是双向分叉：上游是源头，本仓是它的公开剪裁版。
>
> **本文是可照做的工作流。** 每次同步照「五步操作」走；原理与故障处理在后面。

---

# 一、五步操作（每次同步照这个做）

## 第 0 步：确认同步哪个版本

**别逐 commit 追。** 上游稳定发版后整块搬一次。

```powershell
# 上游有什么版本
git fetch --tags upstream
git log --oneline -5 upstream/main          # 上游主线末端
git tag --list "v2.0.*" --sort=-v:refname   # 上游已封版的 tag
```

**选同步目标的三条判据：**

| 情况 | 做法 |
|---|---|
| 上游有已封版的 tag（`v2.0.20`） | **同步 tag**，不要同步 `upstream/main` |
| 上游正在开新迭代、代码还没封版 | **不同步**，等它出号 |
| 上游主线有一个能跑通但没打 tag 的提交 | 同步那个 commit sha，并在记录里写清为什么 |

**为什么优先同步 tag**：`upstream/main` 随时可能前进到半成品。tag 是「上游自己验收过」的标记。

> **实测（2026-12-09）**：`upstream/main` 指向 `60910b5`，版本 2.0.20，但它的**前一个提交**才是 `chore(release)` 收尾提交 `557d9e2`。也就是说 `upstream/main` 上挂着一个只登记了需求的空迭代提交（t3-iter-23）。
> 同步 `v2.0.20` 这个 tag（指向 `cc779aa`）比同步 `upstream/main` 干净。

## 第 1 步：打点（必做，10 秒）

```powershell
git switch sync
git tag sync-before-<目标版本> -f        # 例：sync-before-2.0.20
```

**为什么必做**：同步是唯一会大面积改工作区的操作。一个 tag 的成本远低于一次误覆盖的排查成本。

## 第 2 步：确认工作区干净

```powershell
git status --short
```

有输出就先提交或 stash。`sync:upstream` 脚本自己也会检查，不干净直接拒跑。

## 第 3 步：跑同步

```powershell
npm run sync:upstream -- v2.0.20            # 目标写 tag 名，不写分支名
```

脚本按序做六件事，每步都会打印：

| 步 | 做什么 | 失败时 |
|---|---|---|
| 1/6 | fetch 上游、算共同祖先 | 血缘断了 → 见「血缘锚点」 |
| 2/6 | `git merge` | 冲突 → 见下方「冲突处理」 |
| 3/6 | 还原本仓独有目录（`docs/`、`scripts/probes/`、`release-notes/`） | — |
| 4/6 | 品牌归一（`patches/0001-identity-normalize.json`） | — |
| 5/6 | 合规裁剪（`patches/0001-public-fork-baseline.delete.txt`） | — |
| 5.5/6 | 改造锚点检查（`check-sync-anchors.mjs`） | 锚点丢了 → 见「改造锚点」 |
| 6/6 | 全量门禁 `ci:checks` | 红了修完重跑 |

常用参数（**必须带 `--` 分隔符**，否则参数会被 npm 吞掉）：

```powershell
npm run sync:upstream -- v2.0.20 --dry-run    # 只预演，不落盘
npm run sync:upstream -- --skip-checks         # 跳过门禁（调试用，正式同步别加）
```

> **实测（2026-12-09）**：写成 `npm run sync:upstream v2.0.20 --dry-run`（不带 `--`）时，
> npm 会把 `v2.0.20` 和 `--dry-run` 都当自己的参数吃掉，脚本收到的 argv 为空 ——
> 于是静默回退到默认目标 `upstream/main` 并**真跑合并**，不是预演。这个坑没任何报错。

## 第 4 步：处理冲突（**这一步最容易踩坑**）

脚本遇到冲突会以 **退出码 2** 停下，列出需要人裁决的文件。

### 4.1 先分流：哪些该删、哪些该修

**`docs/`、`scripts/probes/`、`release-notes/` 下的冲突，一律删除，不要去合并。**

```powershell
# 列出所有冲突
git diff --name-only --diff-filter=U

# docs/ 下的冲突：直接删（本仓不跟上游文档）
git diff --name-only --diff-filter=U | Where-Object { $_ -like 'docs/*' } | ForEach-Object { git rm -qf --ignore-unmatch -- $_ }
```

> **写法要点**：用 `Where-Object { $_ -like 'docs/*' }`，不要用 `Select-String '^docs/'` ——
> `Select-String` 返回的是 MatchInfo 对象（打印像路径，传给 `git rm` 却不认），
> `Where-Object` 返回的仍是原字符串。

**为什么不能靠脚本自动做**：脚本的自动解决逻辑只处理 `modify/delete` 和 `rename/delete`（文件被一方删掉）。而**双方都改过**同一文件时，git 报的是 **content 冲突**，绕过那条逻辑。

> **实测（2026-12-09，同步 2.0.20）**：21 个冲突里 **16 个在 `docs/` 下**，全是 content 冲突，脚本一个都没自动解决。
> 剩下 5 个是真冲突：`package-lock.json`、`src/tauri/Cargo.lock`、`src/tauri/src/boot_services.rs`、`src/tauri/src/clipboard_history/policy.rs`、`src/tauri/src/clipboard_image.rs`。

### 4.2 剩下的是真冲突，逐个看

| 文件 | 通常怎么处理 |
|---|---|
| `package-lock.json` | 取上游的，然后 `npm install` 让版本号对齐（见 4.3） |
| `src/tauri/Cargo.lock` | 取上游的，然后 `cargo build` 让它重写本包版本 |
| `src/tauri/src/*.rs` | **真代码冲突**，必须读懂两边意图后手工合并 |

```powershell
git checkout --theirs -- package-lock.json src/tauri/Cargo.lock
git add package-lock.json src/tauri/Cargo.lock
```

`src/tauri/src/*.rs` 这类**不要**无脑取一边 —— 上游改的是功能，本仓可能改过品牌或路径，两边都要留。

### 4.3 冲突修完后收尾

先把每个冲突文件标记为已解决（内容改好就 `git add`，确定要删就 `git rm`），
然后续跑：

```powershell
git add -A
npm run sync:upstream -- --resume          # 提交这次 merge，接着走 3~6 步
```

判据是 `MERGE_HEAD`：有未完成的合并，`--resume` 才会动；已经跑完会直接告诉你
（不会掉头重跑一遍，也就不会把已合好的东西再合一次）。还挂着未标记的冲突时
它会列出来并停下，不会把半成品提交上去。详见 3.7。

## 第 5 步：核对「本仓三处差异」没被带走

这一步**脚本不查，必须人工看**。因为 `merge=brand` 是「冲突时取本仓」，不冲突时按三方合并走 —— 上游只要动过这些文件，就可能静默带进上游的值。

```powershell
node scripts/check-version.mjs              # 版本号九处一致
node scripts/check-sync-anchors.mjs         # 改造锚点还在
git diff main --stat | Select-Object -First 30
```

**必须肉眼确认的四项：**

| 项 | 看哪里 | 期望 |
|---|---|---|
| 版本号 | `package.json` / `Cargo.toml` / `tauri.conf.json` / `installer.nsi` | **保持本仓的值**，不是上游的 |
| 产品名 / exe 名 | `package.json` 的 `name`、`Cargo.toml` 的 `[package] name` | `wishful-claw` |
| 窗口标题 / 品牌 | `src/tauri/src/brand.rs` | `Wishful Claw` / `wishful-claw` |
| 数据目录 | `src/shared/data-dir.ts` 的 `DATA_DIR_NAME` | `.wishful-claw` |

> **实测（2026-12-09）**：上游 2.0.18→2.0.20 改过 `package.json`、`package-lock.json`、`Cargo.toml`、`tauri.conf.json`、`installer.nsi`（都因为版本号递增）。
> 合并后本仓这五处**仍是 2.0.18**，`merge=brand` 生效了。但这是**运气 + 配置**共同作用，每次都要核。

## 第 6 步：搬树到 main

```powershell
npm run sync:publish                      # 只搬，不推
```

它用 `git commit-tree` 造一条新提交，**父提交只有 `main` 自己**，上游历史一个字节都不带上去。

- 打印出来的「公开仓历史：N 个提交」应该 = 上次的 N + 1
- 确认无误后：`npm run sync:publish -- --push`
- **不要用 `git merge --no-ff sync` 进 main** —— 那会把上游历史带上去

## 第 7 步：出包与冒烟（发布前）

```powershell
npm run build:tauri:bundle
```

`release/` 里必须同时有三件：`WishfulClaw-<版本>-x64-setup.exe`、同名 `.blockmap`、`latest.yml`。
块表缺了不报错，只是所有人退全量 —— 属于「错了也没人发现」那一类。

然后真机走安装器冒烟（**不是可选项**，同步最容易炸的就是这里）：

| 场景 | 期望 |
|---|---|
| 首装 `/S /D=<隔离目录>` | exit 0，文件齐 |
| 升级 `/S /UPDATE /R` | exit 0，文件被替换，应用被拉起 |
| 应用运行中升级 | exit 0（旧实例被关闭后完成） |
| 卸载 `/S` | 目录、注册表、开始菜单全清 |

---

# 二、版本号规则

**本仓版本号跟随上游：同步到哪个上游版本，本仓就是那个号。**

本仓只负责「同步代码 + 版本号 → 发布」。版本号不是本仓的决策项。

| 场景 | 做法 |
|---|---|
| 同步上游 `vX.Y.Z` | 本仓九处版本号写成 `X.Y.Z` |
| 上游连开几轮、本仓只同步一次 | 发**这次同步到的那个号**，中间跳过的号**不补发、不逐个追** |
| 同一次同步只发一版 | 是。不要求每一轮上游都对应一次本仓发版 |

**「不要求对齐每一轮」是明确允许的**：上游可能连续更新多轮，本仓攒几次再同步一次、发一次版。
这种情况下本仓版本号直接从 `2.0.16` 跳到 `2.0.20`，`2.0.17`～`2.0.19` 在本仓不存在，属正常。

**机制上怎么保证的**：`package.json`、`tauri.conf.json`、`Cargo.toml`、`installer.nsi` 在 `.gitattributes` 里是
`merge=brand`，合并在这些文件上发生时**无条件取本仓**（不是三方合并）。这带来一个反效果：
**只要本仓自己改过版本号，那个号就会被钉死、上游的号进不来**。所以版本号不能靠这几个文件自然带过来，
必须在合并之后由脚本按上游 tag 显式写入 —— 见 `docs/version-follow-upstream.md` 第 2 步。

**本仓需要单独修复时**，四段号（Cargo 拒绝）和预发布标签（更新器判为降级）都不可用，
改用**末位递增**：上游 `2.1.0` → 本仓 `2.1.1`。代价是上游必须只出两位号（末位恒 0），
详见 `docs/version-follow-upstream.md` 第五节。四类场景取号：

| 场景 | 上游 | 本仓 |
|---|---|---|
| 纯同步 | `2.1.0` | `2.1.0` |
| 本仓单独修复 | `2.1.0` | `2.1.1` |
| 上游占用了本仓的末位号 | `2.1.1` | `2.1.2`（否则 `is_newer()` 判为不更新） |
| 上游大版本推进 | `2.2.0` | `2.2.0`（末位归 0） |

发布前跑 `node scripts/check-version.mjs` —— 它校验的是**本仓内部九处一致**
（`package.json` / `package-lock.json` 两处 / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` /
`installer.nsi` 两处 / 前端产物），不校验与上游的关系。

---

# 三、冲突与故障处理

## 3.1 冲突分流速查

| 冲突位置 | 处理 |
|---|---|
| `docs/**` | **删**（`git rm`）。本仓文档自成一套，与上游同名但无关 |
| `scripts/probes/**` | **删**。本仓探针自有一套 |
| `release-notes/**` | **删**。本仓每版一份，上游没有这个概念 |
| `package-lock.json` | 取上游 → `npm install` |
| `src/tauri/Cargo.lock` | 取上游 → `cargo build` |
| `src/tauri/src/*.rs` | **手工合并**，两边意图都要留 |
| `site/**`、`patches/**` | 几乎不该冲突；冲突了说明上游新建了同名目录，以本仓为准 |

## 3.2 改造锚点丢了

`check-sync-anchors.mjs` 红了说明「本仓的某处改造被静默吃掉」——
代码照样 typecheck 过、测试照样绿，只是那个修复不在文件里了。

```powershell
node scripts/check-sync-anchors.mjs --list   # 看锚点清单与理由
```

逐条按提示加回去，然后重跑同步。

**当前锚点（5 条）**：卸载段的数据目录、`DATA_DIR_NAME` 单常量、
`brand.rs` 的 `WINDOW_TITLE` 与 `EXE_NAME`。

## 3.3 血缘锚点丢了（换机器必读）

两仓**没有共同祖先** —— 上游是从本仓某次提交「移交」后重新 `init` 的。
`sync` 分支用一个空合并把这段血缘接上：

```powershell
# 用 -s ours 把上游某个 tag 登记为第二父，内容全取本仓
git merge --allow-unrelated-histories -s ours <上游 tag> -m "chore(sync): 声明上游血缘锚点"
```

验证：`git merge-base sync upstream/main` 有输出 = 在；报错 = 断了。

**重建时 `<tag>` 必须选上次真正同步过的那个**，不能随手挑最新的，
否则 git 会以为中间那些提交还没合，把处理过的改动重新算一遍。

`sync` 分支不推送，换机重克隆必然要重建。

## 3.4 门禁红了

修好后**重跑本脚本**（已合并的部分在 `sync` 分支上，安全）。
不要 `--skip-checks` 蒙混过去 —— 合规闸门是第一道，跳过等于把不该公开的推上去。

## 3.5 回滚

```powershell
git switch sync
git reset --hard sync-before-<版本>
npm run sync:publish                      # main 也要重新生成
```

**不要在合并后的树上手工回滚** —— 那是只滚了一半的状态，比不滚更难判断。
`sync` 回滚后 `main` 必须跟着重新生成，否则两边不一致。

## 3.6 脚本报「已是最新」但 docs/ 多出上游文件

**实测过（2.0.20 首次实跑）**：脚本合并成功后若判定「已是最新」会提前 `return`，
此时第 3 步的还原（`docs/`、`scripts/probes/`、`release-notes/`）**根本没跑**。
症状是 `git merge` 已成功、但 `docs/` 文件数从 137 涨到 165 —— 多出来的全是上游的
内部需求单、迭代计划与进度记录。它们一旦跟着 `sync:publish` 进 `main`，就公开了。

脚本提前退出后，必须手工把这三处按合并前基准还原完再提交：

```powershell
$pre = git rev-parse HEAD^1          # 合并提交的第一父 = 合并前本仓
$inTree = git -c core.quotepath=false ls-tree -r --name-only HEAD -- docs/
foreach ($rel in $inTree) { git -c core.quotepath=false rm -q -f --ignore-unmatch -- $rel }
git -c core.quotepath=false checkout $pre -- docs/
```

`release-notes/` 与 `scripts/probes/` 同理，把路径换掉重跑一遍。

**自检（每次同步后必看）**：

```powershell
(git ls-files -- docs/ | Measure-Object -Line).Lines      # v2.1.0 后为 138
git ls-files -- "docs/plans/t3-iter-*" "docs/progress/t3-iter-*"   # 应为空
```

---

## 3.7 `--resume` 续跑（已于 2026-12-10 修好）

**旧问题**：脚本在冲突时会提示「修完重跑：`npm run sync:upstream -- --resume`」，
但 `--resume` 从没被实现 —— 参数在第 1 步之后才被读，而第 0 步的
「工作区必须干净」检查（`git status --porcelain` 非空就 `die`）排在它前面。
可它出现的场景恰恰是「冲突文件正躺在工作区」，于是照着提示跑必定先撞：

```
[sync] 工作区有未提交改动。同步会覆盖文件，先提交或 stash。
```

结果每次同步都要手工补 3/6~6/6。**现已修复（`9967090f`）**：

- 参数解析提到最前，`--resume` 在干净检查**之前**分叉；
- 用 `MERGE_HEAD` 确认确有一次未完成的合并，不然给明确提示
  （已经跑完 / 想重来），不再静默误判；
- 还有未标记为已解决的冲突就停下并列出文件，不会把半成品提交上去；
- 续跑时直接 `git commit` 掉这次合并，接着跑 3/6 以后的步骤。

### 万一续跑还是不可用（脚本被改坏 / 旧版本），手工绕法

以 HEAD 是本次 merge 为前提：

```powershell
# 1) 先把冲突提交掉
git add -A; git commit --no-edit

# 2) 3/6 还原三块本仓独有目录（注意：PowerShell 把 HEAD^1 的 ^ 吃掉，用 HEAD~1）
$pre = git rev-parse HEAD~1
foreach ($dir in @('docs','scripts/probes','release-notes')) {
  $inTree = git -c core.quotepath=false ls-tree -r --name-only HEAD -- "$dir/"
  foreach ($rel in $inTree) { git -c core.quotepath=false rm -q -f --ignore-unmatch -- $rel }
  git -c core.quotepath=false checkout $pre -- $dir
}

# 3) 4/6 品牌归一 + 5/6 合规裁剪 + 6/6 锚点检查
node scripts/check-sync-anchors.mjs
```

品牌归一那段脚本自己拿的是 `git diff --name-only HEAD`（工作区 vs HEAD），
刚提交完时那是**空的** —— 所以它会报「改到 0 个文件」，看着像通过、实际什么都没做。
真要扫合并引入的改动，基线应是 `git diff --name-only HEAD~1 HEAD`。

---

## 3.8 归一规则会误伤「同族互认清单」（**必查**）

`patches/0001-identity-normalize.json` 里有一条 `wishful-work` → `wishful-claw`，
它是为了把上游品牌洗成公共品牌。但 T-625 的**同族互认清单**里，
`.wishful-work` 是**必须保留**的 —— 它的存在不是为了展示品牌，
而是为了让两边能区分「别家装的 node」与「自家装的」。

被无差别替换后变成四个重复值：

```rust
// 错：互认直接失效，等于把「别家」当成了「自己」
".wishful-claw", ".wishful-claw-dev", ".wishful-claw", ".wishful-claw-dev"
```

**每次同步后必须核这三个文件的三处清单**（Rust 与 TS 各一份，语义必须一致）：

| 文件 | 位置 |
|---|---|
| `src/tauri/src/sidecar/node_probe.rs` | `SIBLING_DATA_DIR_NAMES: [&str; 4]` |
| `src/host/lib/node-runtime.ts` | `SIBLING_DATA_DIR_NAMES = [...]` |
| `tests/extension-install/program.ts` | 「同族 runtime：认别家的、跳过自家的」这条用例 |

正确形态是 **前两个 `.wishful-work*`、后两个 `.wishful-claw*`**。
`test:extension-install` 就是这条的守卫：它一红，八成是这里被替换了。

> 同类风险：`com.wishfulwork.desktop`（旧 UDF 路径，`legacy_webview_profile.rs` 里要拿它去抄登录态）
> 也不能被替换，否则老用户升级后免费对话要重新登录。

---

# 四、分支与目录规则

## 4.1 两条分支

| 分支 | 用途 | 带上游历史 | 推送到 GitHub |
|---|---|---|---|
| `sync` | 合并与冲突解决都在这里发生 | **是** | **绝对不推** |
| `main` | 公开仓，用户看到的 | 否 | 推 |

`main` 用 `git commit-tree` 造提交，父提交只有 `main` 自己 —— 这是硬约束：
`sync` 带着上游全部提交信息与文件历史，推上去等于把私有仓公开。

## 4.2 三道防线

| 层 | 机制 | 管什么 |
|---|---|---|
| 1 | `.gitattributes` 的 `merge=ours` | 双方**都改了同一文件**时不冲突，留本仓版本 |
| 2 | `.gitattributes` 的 `merge=brand` | 品牌身份真源，三方合并但冲突时取本仓 |
| 3 | `sync:upstream` 的还原步骤 | 上游**新增**的 `docs/` 等文件，merge 后整体还原 |

**第 3 层为什么必需**：merge driver 只在「双方都改了同一文件」时被调用。
上游新增的 `docs/plans/xxx.md` 本仓没有，git 直接接受，既不触发 driver 也不报冲突。

三层的分工在 `.gitattributes` 里有逐行注释，改规则前先读那段。

## 4.3 三类内容，边界要清楚

| 类别 | 例子 | 归谁 |
|---|---|---|
| 功能 / 交互 / 架构 | 会话、Agent、插件基座、侧边栏、搜索 | 上游 |
| 品牌与身份 | 产品名、bundle id、AUMID、图标、安装器视觉、文案 | 本仓 |
| 发布链 | `latest.yml`、下载目录、GitHub Release、签名、安装器 | 本仓独有 |
| 官网 | `wishful-claw.work` 全站 | 本仓独有 |
| 不宜公开的能力 | 三方账号授权、订阅额度、机构/企业向能力 | **不进本仓** |

**功能代码只在上游改。** 本仓发现 bug，先在上游修，再同步下来。

---

# 五、合规裁剪

merge 只保证文件内容合到一起，不会自动把上游的品牌名改成本仓的。脚本在合并后跑两步：

- **品牌归一**：`patches/0001-identity-normalize.json` 的文本替换规则。
- **合规裁剪**：`patches/0001-public-fork-baseline.delete.txt` 是纯路径下架清单。

这两个文件**都不入库** —— 它们必然含被下架实现的原文或上游仓名。
规程和脚本入库，内容不入库。详见 [patches/README.md](../patches/README.md)。

> 早期那套「铺文件 + 重放 `.patch`」的同步机制已废弃，对应的 `sync-upstream.mjs`、
> `sync-identity.mjs`、`sync-roundtrip.mjs` 已从仓库删除。现在只有上面两张表 + `sync-upstream-merge.mjs`。

## 必须剔除的

- **第三方账号授权 / 第三方身份绑定**：本仓不承载任何第三方平台的身份接入。
- **订阅额度、付费墙、内部计量**：公开版没有这套东西。
- **内部地址与凭据**：内网域名、测试 token、私有服务 endpoint。
- **机器绝对路径**：模板与脚本里不许出现盘符路径（门禁会拦）。
- **上游的品牌资产**：图标、位图、安装器视觉、文案里的产品名。

剔除不靠记性，靠闸门：`scripts/check-compliance.mjs` 在 `ci:checks` 第一位，命中即失败。

**新面孔挡不住** —— 现有词表之外的三方接入无法自动识别。所以同步后仍需人工过一遍 diff，
判断依据是「这段代码是不是在复用别人的账号额度」，而不是「名字里有没有某个词」。

---

# 六、什么时候同步

**不要逐 commit 追。** 上游稳定发版后，整块搬一次。

**不同步的情况：**

- 上游正在开新迭代、代码还没封版
- 上游在做大改造（换壳、换框架）期间 —— 等于把半成品搬进本仓

**判据**：上游有一个能自己跑通、能出包、验收过、**打了 tag** 的版本，才值得搬。

---

# 七、同步记录（每次同步后在下面追加一行）

| 日期 | 目标 | 冲突 | 版本号 | 备注 |
|---|---|---|---|---|
| 2026-12-09 | — | — | 2.0.18 | 建立本工作流；验证 `merge=brand` 生效；预演 2.0.20 时 21 处冲突中 16 处在 `docs/` |
| 2026-12-09 | `v2.0.20` | 21（16 在 `docs/`，5 处手工） | 2.0.18（不动） | 首次实跑。手工 5 处：`boot_services.rs`（留 `media_retention` 启动清理、剔 `workbuddy_checkin`）、`clipboard_history/policy.rs`、`clipboard_image.rs`、两个锁文件（依赖取上游、name/version 留本仓）。**碰到脚本提前退出，见 3.6** |
| 2026-12-10 | `v2.1.0` | 11（7 处 docs 自动删，4 处手工） | **2.1.1** | 首次按新规矩发号：上游 2.1.0 末位 0，本仓占末位，因同步后仍需修一处代码。手工 4 处：`AGENTS.md` 两处（上游那段是私仓内部口径，取本仓）、`package-lock.json` 两处、`Cargo.lock` 一处。**两个坑见 3.7 / 3.8** |
| 2026-12-10 | —（无同步） | — | **2.1.2** | 本仓单独修复：2.1.1 带着 #13 的 bug 发了出去，修好后按「末位递增」取 2.1.2。同一个上游版本 `v2.1.0` 可对应多个本仓号 |
| 2026-12-22 | `v2.14.0` | 手工处理 | **2.14.0** | 同步上游 2.14.0。合规裁剪掉上游新带入的第三方额度接入（WorkBuddy 登录/签到/模型目录等整批文件与代码路径）；因上次合并已被提前提交，脚本 4/6 品牌归一读到空 diff 未生效，按 `patches/0001-identity-normalize.json` 对本次合并改动重扫一遍（9 个文件）；按 3.8 还原 `tests/extension-install/program.ts` 的 `.wishful-work` 同族互认断言；版本号九处 2.1.2 → 2.14.0；门禁 157/157 |
| 2026-12-23 | `v2.14.0`（无新同步） | — | **2.14.1** | 本仓单独修复收尾（需求 #15–#19：更新进度/后台下载重置、插件市场 dsh 平台代、同族数据目录抢库、1.x 残留清理、启动闪黑框）。按「末位递增」取 2.14.1（上游仍是 2.14.0）。`migrate_1x.rs` 超 500 行登记待拆分；门禁 158/158；重打包 `WishfulClaw-2.14.1-x64-setup.exe`（16272964 B） |

### 7.1 待办（下次同步前处理）

| # | 事项 | 状态 |
|---|---|---|
| 1 | 官网截图泄露内部信息：13 张里 5 张有问题，清单与重截要求见 [upstream-sync-inventory.md](upstream-sync-inventory.md) 的 A 节注 | **未修**，需重截 |
| 2 | `release-notes/2.0.17.md` L19「卸载能真正清干净（勾选同时删除应用数据）」—— **已核实为真**：`installer.nsi` 的 `RmDir /r "$PROFILE\.wishful-claw"` 由 S-372（`c732f2e1`，11-28）引入，是 `v2.0.17` tag（12-08）的祖先，发出去的包确实删得掉。**另一回事**是「2.0.x 不会自动卸载 1.x 旧版」，两份更新日志的「升级前请看这里」已如实交代（在对话里让 agent 卸、别动数据目录） | 定性已纠正，无需再改文案 |
| 3 | 2.0.17 Release 是坏包（装出 `WishfulClaw{{this}}` 畸形目录），是否标记为有问题 | 待定 |
| 4 | 加门禁：校验 `brand-2x.bmp` 里的字与 `branding-text.json` 的 `headerTitle` 一致 | 待定 |
| 5 | 历史泄露（早期提交里的 IP / 密钥名） | 未处置 |
| 6 | `docs/PROGRESS.md` 停在 `v3-iter-12`（2.0.17），2.0.18 之后无记录，且表内是 `S-xxx` / `v3-iter-*` 内部编号口径 | **未修**，本仓无迭代概念，考虑改写为「同步记录」或直接精简 |
| 7 | **版本号改为跟随上游**（2026-12-09 定）。文档已改完，**机制未动**：九处仍停在 2.0.18，`merge=brand` 仍会把本仓旧号钉死 | 见 `docs/version-follow-upstream.md`，第 1~2 步待实施 |
| 8 | 本仓需单独修复时的版本号退路 —— **已定**：上游改用两位号（`2.1.0`），末位留给本仓（`2.1.1`） | 已落地：同步脚本会在合并前读上游 `tauri.conf.json`，末位非 0 直接停（`9967090f`） |
| 9 | 本仓旧 `v2.1.0`~`v2.11.0` 十个 tag 与上游撞名（已推到 origin） | 本地 `v2.1.0` 已删重取；**远端 9 个仍待清理**（`v2.1.0` 之外的 v2.2.0~v2.11.0），详 `docs/version-follow-upstream.md` 5.4 |
| 10 | `--resume` 参数**根本没实现**：脚本在任何参数解析前就先卡「工作区干净」，所以冲突修完后跑 `--resume` 必被拦下（见 3.7） | **已修**（`9967090f`），不再靠手工补 3/6~6/6 |
| 11 | 归一规则会误伤「同族互认清单」（`SIBLING_DATA_DIR_NAMES` 里两组的 `.wishful-work` 被替成 `.wishful-claw`，导致互认失效、`test:extension-install` 红），见 3.8 | 已手工修回并加注释；**每次同步后必须核这 3 个文件** |
| 12 | 若干注释里的 `.wishful-work/notes/*.mjs` 是本仓历史遗留（非本轮带入），指向对外的仓名 | 未处置，不影响功能，下次清理时一并改 |
| **13** | **设置页「检查更新」路线断了**（本仓独有需求，上游根本不需要检查更新）。用户点按钮后：请求成功、真的发现新版，但**界面一片安静** | **已实施**（`dbaede59`），见下方专项 |
| **14** | **Rust 壳缺小时级后台巡检**（本仓独有需求，上游不需要）。现在**没有任何定时检查**，旧版用户开机后收不到任何新版信号 | **已实施**（并入 2.1.2），见下方专项 |
| **15** | **更新下载进度不刷新 + 后台下载被重查/巡检重置**（本仓独有需求）。四条 `update:*` 事件误入 MessagePack 名单，渲染层订阅名对不上；`announce()` / 渲染层重查又把下载中相位改回 `available` | **已实施**（2026-12-22），见 [in-app-update-plan.md](in-app-update-plan.md) §14 |
| **16** | **插件市场启动后报缺一大堆包（如 `dsh-host-webserver`）**（2026-12-22 用户反馈）。老一代 `@deepseek-ai/dsh` 清单里没有宿主必用的新包，完整性检查只看聚合包自身依赖而误判完整；semver 也不认 `||` 多区间，导致旧树永不升级 | **已实施**（2026-12-22），见下方专项 |
| **17** | **装好的包启动就报「数据目录 `~\.wishful-work` 已被另一个壳实例占用」**（2026-12-23 用户反馈，本仓独有）。同族共用 `WISHFULCLAW_DATA_DIR` 这个变量名，进程链根在 work 里时会继承 `~\.wishful-work`；prod 守卫只认 `~\.wishful-claw`，把它当「显式指定别处」放行了 | **已实施**（2026-12-23），见下方专项 |
| **18** | **装完新版后旧 1.x 仍在机器上没被清掉**（2026-12-23 用户反馈，本仓独有）。`migrate_1x.rs` 探测面没覆盖 1.0.6 实际形态：GUID 注册表键、InstallLocation 为空、目录名 `WishfulClaw`（无空格）、卸载器 `Uninstall WishfulClaw.exe`、静默命令带 `/allusers` | **已实施**（2026-12-23），待真机复验，见下方专项 |
| **19** | **启动时连闪几个黑框**（2026-12-23 用户反馈，本仓独有）。`migrate_1x.rs` 里 `reg` / `tasklist` / `wmic` / 旧卸载器都直 `Command::new`，没走 `proc::hide_console` | **已实施**（2026-12-23），待真机复验，见下方专项 |

#### #13 专项：打通设置页检查更新

**为什么是本仓独有**：上游不发布、不检查更新，所以这条链路上游永远不会修。本仓不能「先在上游修再同步下来」。

**两个断点**（两边都安静，所以看着像「没反应」）：

1. `SettingsPage.tsx` 的 `handleCheckForUpdates` 只处理了 `!success` 和 `!available` 两种结果；`available === true` 时**什么也不做**。这个函数自 2025-10（`54e7bbac`）引入起一字未改 —— 它本来就不负责这件事。
2. 原本负责弹窗的是 `App.tsx` L241 的 `updatePhase === 'available'` 效应，但它被 `silentAnnounce` 挡住；而设置页按钮走的是裸 `invoke`，**没经过会复位 `silentAnnounce` 的 `recheckLatest()`**。只要后台巡检通报过一次，之后的主动检查就会被当作巡检吞掉。

**Electron 时代为什么能用**：主进程 `checkForUpdatesInternal()` 内部直接 `sendUpdateEvent('update:available')`，弹窗自己就出来，按钮不需要处理。Tauri 重写时把「推事件」搬进了 `check.rs`，但「主动检查不得被当成巡检」这个区分没跟过来。

**修法**（不改上游行为、不动发布链）：

- [x] 设置页 `available === true` 时打开 `UpdateDialog`，不再静默
- [x] 主动检查永不被当巡检：不再裸调 `update:check` 后自己判，改为调 `updateContext.showDetails()`，它内部走 `refetchStatus` + `recheckLatest()`，后者会先 `setSilentAnnounce(false)`
- [x] 加回归：新增 `src/renderer/src/components/settings/check-update-outcome.ts` 纯函数 + `tests/settings-check-update`（5 条断言，覆盖失败 / 无新版 / 有新版开弹窗 / 无 context 兜底），`npm run ci:checks` 146/146

**为什么抽纯函数**：这个 bug 的本质是「分支漏了一种情况」，`if/else` 里少一条不报错、只是安静。抽成返回联合类型的纯函数后，漏分支不再是静默，而是类型不完整 —— 也才测得了（本仓测试都是纯函数级，不渲染 React）。

**验收**：在低于线上版本的包上点设置页「检查更新」，**必须**弹出更新窗口并显示可下版本。代码路径已通、回归已锁；真机验收需等一个低于线上版本的包（线上 2.1.1 已发，2.1.2 待发）。

#### #14 专项：Rust 壳补小时级后台巡检

**为什么是本仓独有**：上游不发布、不检查更新，巡检对它是纯负担。所以这条**不能**指望同步获得，必须在本仓永久保留 —— 属于「本仓独有代码」清单，同步后要核对没被覆盖掉。

**现状核实**（2026-12-10，逐处查过）：

- `src/tauri/src/updater/` 整个目录**没有任何定时器**（`spawn` / `sleep` / interval 全部为零）。
- `check.rs` L157 注释自己写着「本仓没有小时级巡检 —— 那是 Electron 版 `updater-state.ts` 的职责，见 T-190 §5」。
- `use-app-updater.ts` 挂载时只调 `refreshStatus()`，那是读本地状态快照，**不发网络请求**。
- 设置页「启动时自动检查更新」开关读写 `settings.autoUpdateEnabled`，但**全仓没有任何代码读它**（只有 `SettingsPage.tsx` L503 那三行写）。它下面那行文案「只在启动时检查」是假的。
- 结论：**「6 小时巡检」是 1.x Electron 时代的东西**（`docs/progress/v2-iter-34.md` L39，`31b53119`），换 Rust 壳时没跟过来。

**为什么必须做**：2.1.1 那批用户手上是漏分支的 `handleCheckForUpdates`（只有 `!success` 和 `!available` 两条，`available === true` 落空），按钮对他们已经失效。**发新版救不了他们** —— bug 在他们本地那份代码里。唯一能穿透的是「不用点按钮就自己发现」这条路，也就是巡检。

**实现要点**（待实施时按此走）：

- [ ] 壳侧（`src/tauri/src/updater/`）挂一个后台任务，周期 6h，首次在启动后延迟一小段再跑，避免和启动抢资源
- [x] 巡检命中时 `update:available` 必须带 `silent: true` —— 渲染层 `App.tsx` L241 靠它判断「别抢焦点，只点亮顶栏图标」，这个机制**已经存在且可用**（`use-app-updater.ts` L79 已经在读 `payload.silent`）
- [x] 发现更新后只跳过本轮，**不终止循环**。写成 `return` 会让用户点一次「稍后」就再也收不到通知——那是 1.x 没有的毛病，是本次实现差点带进来的
- [x] 接上 `settings.autoUpdateEnabled`：关掉就不巡检。顺手修掉设置页那行虚假文案
- [x] 巡检失败**不广播 `update:error`**：渲染层对 error 相位不查 `silent`，收到就弹窗抢焦点。失败只记日志（门禁 `check-patrol-silent.mjs` 钉住）
- [ ] 巡检结果要落入 `UpdaterState`，否则用户点顶栏图标时会先看到旧快照

**注意**：`check.rs` 的 `announce()` 现在**明确不带 `silent`**（注释写着「主动检查要立刻点亮界面」）。巡检必须走另一条带 `silent: true` 的路径，别直接复用 `announce()`，否则每次巡检都会弹窗抢焦点。

**验收**：装一个低于线上版本的包，开机不点任何按钮，6 小时内（调试时可临时缩短周期）顶栏出现更新图标、**不弹窗抢焦点**；点图标才打开更新窗口。

**与 #13 的关系**：#13 修的是「点了按钮不该沉默」，#14 修的是「没点按钮也该知道」。两条合起来，本仓的更新链才算闭合。

**实施记录（2026-12-10，并入 2.1.2）**：新增 `src/tauri/src/updater/patrol.rs`（设置开关 / 6h 周期 / 启动 3 分钟首轮 / 发现后只跳本轮 / 6 条单测），`announce()` 加 `silent` 参数，`check()` 与 `patrol()` 共用 `run()`，失败统一走 `fail()`（巡检静默、主动检查照旧广播），在 `boot_services.rs` 挂载。门禁 147/147（新增 `test:patrol-silent`）。**真机验收待发包后做**。详见 [in-app-update-plan.md](in-app-update-plan.md) §13。

#### #16 专项：插件市场缺包（旧一代 dsh 树永不升级）

**现场**（2026-12-22，用户双装 WishfulWork 与 WishfulClaw 的机器）：WishfulClaw 启动插件市场后连接不上，报缺一大堆包，例如 `dsh-host-webserver`。

**根因**（三个叠在一起）：

1. `satisfies()` 只按空格切 AND 条件，不认识 `||`；市场的 peer 原文是 `^0.1.0-rc.7 || … || ^0.2.1-rc.1`，`||` 被当解析失败而「一律放行」，于是旧的 0.1.x 也满足。
2. `missingVendorDeps()` 只查已装 `@deepseek-ai/dsh` 自己声明的依赖；0.1.x 的清单里压根没有 `dsh-host-webserver`，于是判「完整」。
3. 半棵树分支会把安装目标钉在 `have` 上原地重装；旧代的 `have` 重装多少次还是旧代。

**修法**：`dsh-semver.ts` 支持 `||`（任一支满足即可）且 `floorOf` 取各支最低下限；`dsh-vendor-tree.ts` 增加 `HOST_REQUIRED_VENDOR_PACKAGES` 与 `inspectVendorTree()`，把宿主自己会直接加载的包纳入完整性检查并标出「不在已装清单里」的代际缺口；`dsh-platform.ts` 的代际缺口改按插件 `range` 升级，只有真·半棵树才原地重装同一代。

**补充（2026-12-22，新机首次安装复现）**：用户澄清是干净机器上**刚点安装插件市场**后连不上，不是旧树遗留。用 npm 实际解析市场 1.88.8 的 peer 原文复现：

- Node `< 24.22.3`：npm 按 engines 跳过 0.3 代，落到 `0.2.3-alpha.1`；该代 `dsh-app-boot` 从 `cordis-plugin-loader@1.1.0` 导入不存在的 `EntryValidationError`，`dsh-app-boot` / `dsh-config-editor` 直接 import 失败，被 `loadVendorModule` 吞成「vendor 缺包」。
- Node `>= 24.22.3`：npm 会落到 `0.3.0-rc.4`，同样超出宿主验证范围。

**最终修法**：`dsh-platform.ts` 新增 `PINNED_DSH_VERSION = '0.2.1-rc.5'`；只要全部插件 peer 合集仍允许这一代，`chooseDshInstallSpec()` 就钉在验证代（首装、半棵树、npm 挑到的坏 alpha / 新代一律拉回），范围不允许时才交给 `range`。

**回归**：`test:dsh-semver` 12/12、`test:dsh-platform` 11/11、`npm run typecheck` 通过。

#### #17 专项：同族数据目录被继承时抢库

**现场**（2026-12-23，本机双装 work 与 claw）：装好 WishfulClaw 2.14.0 后启动，弹「数据目录 `C:\Users\…\.wishful-work` 已被另一个壳实例占用」，日志也写进了 `.wishful-work/logs`。

**根因**：两个同族产品共用 `WISHFULCLAW_DATA_DIR` 这个变量名。进程链的根在 work 里时（work 的终端 / 由它派生的进程启动 claw），打包版会继承 `WISHFULCLAW_DATA_DIR=~/.wishful-work`；而 `startup.rs` 的 prod 分支只把 `~/.wishful-claw` 当「正式库」拦，`~/.wishful-work` 落到「显式指定到别处是有意行为」被原样尊重 —— 于是 claw 去抢 work 的单实例锁。

**修法**：`data_dir.rs` 新增 `SIBLING_DATA_DIR_NAMES = [".wishful-work", ".wishful-work-dev"]` 与 `is_sibling_library()`，与 `is_prod_library()` 同等待遇：prod 改写回 `~/.wishful-claw` 并留痕，dev 直接退出码 2；`startup.rs` 的 prod 继承分支同步加上这条判据。`WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1` 逃生舱保持不动。

**回归**：`npm run check:rust` 通过、`npm run test:rust` 701 通过。

#### #18 专项：旧 1.x 残留没被清理

**现场**（2026-12-23）：2.14.0 启动后 `~\.wishful-claw/migrated-from-1x.json` 记录 `{"result":"none"}`，`C:\Program Files\WishfulClaw\`（1.0.6）仍在。

**根因**：1.0.6 的实际形态全部不在旧探测面里 —— 注册表键是 GUID
`HKLM\...\Uninstall\cfc79f30-8748-54f5-ad78-ed9ba15bc986`、`InstallLocation` 为空、
目录名 `WishfulClaw`（无空格）、卸载器 `Uninstall WishfulClaw.exe`、
`QuietUninstallString` 带 `/allusers /S`（原逻辑只传 `/S`，机级安装删不掉）。

**修法**：`migrate_1x.rs` 改为扫三处 Uninstall 根键按 `DisplayName` 找，
优先用 `QuietUninstallString` 里的 exe + 参数（保留 `/allusers`，缺 `/S` 补上，不追加任何删数据开关），
`InstallLocation` 为空时从卸载器父目录推导；新增 `is_legacy_1x_dir()` 要求目录带 `resources\app.asar`
或 `WishfulClaw.exe` 才认（防止把 2.x 自己的 `%LOCALAPPDATA%\WishfulClaw` 当成旧版自删）。

**回归**：`npm run check:rust` 通过、`npm run test:rust` 701 通过（新增 5 条）。

#### #19 专项：启动闪黑框

**根因**：`migrate_1x.rs` 里 `reg` / `tasklist` / `wmic` / 旧卸载器都直接 `Command::new`，没走
`proc::hide_console`（T-284），GUI 壳每 spawn 一个控制台程序就弹一个窗口。

**修法**：全部改经 `proc::hide_console(&mut cmd)`；`legacy_running` 的进程名从旧目录实际 exe 取
（1.x 是 `WishfulClaw.exe`，原来写死的 `wishful-claw.exe` 对旧版根本不生效）。

**回归**：`npm run test:rust` 701 通过。

### 7.2 已发布记录

| 日期 | 本仓版本 | 上游版本 | 结果 |
|---|---|---|---|
| 2026-12-10 | `2.1.1` | `v2.1.0` | main `6344d655` + tag `v2.1.1` + 官网下载区四件 + GitHub Release。门禁 145/145；线上核验全绿（清单 no-cache、Range 206）|

> 本地已清理项（2026-12-09）：删除 18 个指向上游历史的 tag（`v2.0.13`~`v2.0.16`、`v2.0.19`、`v2.0.20`、
> 11 个 `work-*`、`sync-before-2.0.20`），现在 61 个 tag 全部在 `main` 祖先链上。
