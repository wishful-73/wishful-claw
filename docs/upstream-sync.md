# 基线同步：把上游改动带进本仓

> 一句话：**本仓不独立长出功能。** 功能在上游长，本仓只做三件事 —— 同步进来、去掉不能公开的、补上公开面自己的东西。
> 这是单向流，不是双向分叉：上游是源头，本仓是它的公开剪裁版。

## 同步 = 一次 `git merge`

本仓与上游现在**共享共同祖先**，同步就是一次普通的三方合并：

```bash
git switch sync
npm run sync:upstream          # fetch → merge → 还原 → 归一 → 裁剪 → 门禁
npm run sync:publish           # 树搬到 main（压成一条提交，不带上游历史）
```

`sync:upstream` 可以带参：

| 参数 | 作用 |
|---|---|
| `<分支或 tag>` | 同步目标，默认 `upstream/main` |
| `--dry-run` | 只预演，不落盘 |
| `--skip-checks` | 跳过末尾的 `ci:checks`（调试用，正式同步不要加） |

需要人工裁决时脚本以退出码 2 停下并列出冲突文件；修完 `git add` 后重跑即可，放弃用 `git merge --abort`。

## 为什么不是「脚本铺文件」

曾经的做法是：脚本把上游文件逐个复制过来，再跑身份表、品牌归一、重放改造补丁。
这套东西**是在用脚本重新实现 git 已有的三方合并**，代价是每次都要维护补丁能否贴上的脆弱平衡 ——
补丁是 diff，上游改一行上下文就贴不上，于是每次同步都在修补丁本身。

改成真 `git merge` 之后，冲突由 git 自己按行判断：上游改的块取上游，本仓改的块取本仓，
只有两边动到同一块才需要人看。上游只开发功能、很少碰品牌位，所以这种情形很少。

## 血缘锚点（换机器必读）

两仓原本**没有共同祖先**——上游是从本仓某次提交「移交」后重新 `init` 的。
`sync` 分支用一个空合并提交把这段血缘接上：

```bash
# 本仓 sync 分支的某个提交，用 -s ours 把上游 v2.0.16 登记为第二父
git merge --allow-unrelated-histories -s ours <上游 tag> -m "chore(sync): 声明上游血缘锚点"
```

`-s ours` 表示**内容全部取本仓**，这次合并不引入上游任何文件，只为让 `git merge-base` 从此有效。

验证锚点在不在：

```bash
git merge-base sync upstream/main     # 有输出 = 在；报错 = 断了
```

**断了怎么办**（换机器、重克隆时必然发生，因为 `sync` 分支不推送）：

```bash
git remote add upstream <上游仓库路径>
git fetch upstream
git switch -c sync main
git merge --allow-unrelated-histories -s ours <上次同步的上游 tag> -m "chore(sync): 重建血缘锚点"
git reset --hard <上次同步完成后的 sync 内容>   # 若手上有备份提交
```

关键是 `<上次同步的上游 tag>` 必须选**上次真正同步过的那个版本**，不能随手挑最新的，
否则 git 会以为中间那些提交还没合，把已经处理过的改动重新算一遍。

## 两条分支，必须分清

| 分支 | 用途 | 带上游历史 | 推送到 GitHub |
|---|---|---|---|
| `sync` | 合并与冲突解决都在这里发生 | **是** | **绝对不推** |
| `main` | 公开仓，用户看到的 | 否 | 推 |

`main` 用 `git commit-tree` 造提交，父提交只有 `main` 自己 —— 这是硬约束：
`sync` 带着上游全部提交信息与文件历史，推上去等于把私有仓公开。

`npm run sync:publish` 做的就是这件事，它打印新 `main` 的提交数与父提交，提交数应该 = 本仓原历史 + 1。

## 三道防线，各管一段

同步时「本仓的东西不要被上游盖掉」由三层保证，缺一层就有盲区：

| 层 | 机制 | 管什么 |
|---|---|---|
| 1 | `.gitattributes` 的 `merge=ours` | 双方**都改了同一文件**时不冲突，留本仓版本 |
| 2 | `.gitattributes` 的 `merge=brand` | 品牌身份真源，三方合并但冲突时取本仓 |
| 3 | `sync:upstream` 的还原步骤 | 上游**新增**的 `docs/` 等文件，merge 后整体还原到合并前的树 |

**为什么需要第 3 层**：merge driver 只在「双方都改了同一文件」时被调用。
上游新增的 `docs/plans/xxx.md` 本仓没有，git 直接接受，既不触发 driver 也不报冲突。
`modify/delete` 类冲突同理绕过 driver。所以脚本在合并后按目录整体还原 `docs/`、
`scripts/probes/`、`release-notes/`。

三层的分工在 `.gitattributes` 里有逐行注释，改规则前先读那段。

## 三类内容，边界要清楚

| 类别 | 例子 | 归谁 |
|---|---|---|
| 功能 / 交互 / 架构 | 会话、Agent、插件基座、侧边栏、搜索 | 上游 |
| 品牌与身份 | 产品名、bundle id、AUMID、图标、安装器视觉、文案 | 本仓 |
| 发布链 | `latest.yml`、下载目录、GitHub Release、签名、安装器 | 本仓独有 |
| 官网 | `wishful-claw.work` 全站 | 本仓独有 |
| 不宜公开的能力 | 三方账号授权、订阅额度、机构/企业向能力 | **不进本仓** |

**功能代码只在上游改。** 本仓发现 bug，先在上游修，再同步下来。
真有只能在公开仓做的修补，做完要写进 `patches/`，否则下次同步会被覆盖。

## 品牌归一与合规裁剪

merge 只保证文件内容合到一起，不会自动把上游的品牌名改成本仓的。脚本在合并后跑两步：

- **品牌归一**：`patches/0001-identity-normalize.json` 的文本替换规则。上游若在某些注释、字符串、
  测试断言里带了品牌词，这一步统一改回。
- **合规裁剪**：`patches/0001-public-fork-baseline.delete.txt` 是纯路径下架清单，
  列出的路径同步时直接删除，不留在仓库里。

这两个文件**都不入库**——它们必然含被下架实现的原文或上游仓名，公开出去等于把删掉的东西又发一遍。
规程和脚本入库，内容不入库。详见 [patches/README.md](../patches/README.md)。

## 覆盖后必须恢复的清单

| 项 | 位置 | 判据 |
|---|---|---|
| 产品名 / 可执行名 | `package.json`、`src/tauri/tauri.conf.json`、`src/tauri/Cargo.toml` | 构建产物的 exe 名与应用显示名 |
| 版本号 | 同上 + `Cargo.lock` + 前端产物 + `src/tauri/nsis/installer.nsi` | `node scripts/check-version.mjs` 全绿（九处一致） |
| 应用标识 / AUMID | `tauri.conf.json`、`ui-strings.nsh` | 任务栏分组、卸载项名称 |
| 安装器品牌 | `src/tauri/nsis/**`、`branding/` | 安装器窗口标题、位图、注册表 Publisher |
| 更新链 | `src/tauri/src/updater/**`（`manifest.rs` / `diff.rs` / `blockmap.rs` 三份是本仓自有）、`scripts/lib/latest-manifest.mjs`、`scripts/lib/blockmap.mjs` | 清单是自产的 `latest.yml`，不依赖上游的更新组件；块表与清单同批产 |
| 忽略规则 | `.gitignore` | `docs/plans/**`、`.wishful-*/`（本地临时工作区）不入库 |
| 文档口径 | `docs/**` | 命令、体积、架构与实际一致 |

## 覆盖后必须剔除的

- **第三方账号授权 / 第三方身份绑定**：本仓不承载任何第三方平台的身份接入。
- **订阅额度、付费墙、内部计量**：公开版没有这套东西。
- **内部地址与凭据**：内网域名、测试 token、私有服务 endpoint。
- **机器绝对路径**：模板与脚本里不许出现盘符路径（门禁会拦）。
- **上游的品牌资产**：图标、位图、安装器视觉、文案里的产品名。

剔除不靠记性，靠闸门：`scripts/check-compliance.mjs` 在 `ci:checks` 第一位，命中即失败。
新面孔（现有词表之外的三方接入）挡不住，所以同步后仍需人工过一遍 diff —— 判断依据是
「这段代码是不是在复用别人的账号额度」，而不是「名字里有没有某个词」。

## 判据（同步完必须全绿）

`sync:upstream` 末尾会自动跑 `ci:checks`，此外建议单独确认：

```bash
node scripts/check-version.mjs      # 九处版本号一致
npm run build:tauri:bundle          # 出包
```

出包后确认 `release/` 里同时有三件：`WishfulClaw-<版本>-x64-setup.exe`、它自己的 `.blockmap`、
`latest.yml`。块表缺了不报错，只是所有人退全量 —— 属于「错了也没人发现」那一类。

然后真机走一遍安装器冒烟（**不是可选项**，覆盖最容易炸的就是这里）：

| 场景 | 期望 |
|---|---|
| 首装 `/S /D=<隔离目录>` | exit 0，文件齐 |
| 升级 `/S /UPDATE /R` | exit 0，文件被替换，应用被拉起 |
| 应用运行中升级 | exit 0（旧实例被关闭后完成） |
| 卸载 `/S` | 目录、注册表、开始菜单全清 |

## 回滚

同步前一定打点，一个 `git tag` 的成本远低于一次误覆盖的排查成本。

```bash
git tag sync-before-<版本>          # 同步前
git reset --hard sync-before-<版本>  # 出问题
```

**不要在合并后的树上手工回滚** —— 那是只滚了一半的状态，比不滚更难判断。
`sync` 分支回滚后，`main` 也要用 `sync:publish` 重新生成，否则两边不一致。

## 什么时候同步

**不要逐 commit 追。** 上游稳定发版后，整块搬一次。上游在做大改造（换壳、换框架）期间同步，等于把它的半成品搬进本仓，然后两个人一起在停机坪上修飞机。

判断标准：上游有一个能自己跑通、能出包、验收过的版本，才值得搬。
