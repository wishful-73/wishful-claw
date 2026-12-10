# 迭代收尾与发布（SOP）

> ✅ **本文已于 2026-11-27 按 2.0 重写（刀 4 / 刀 5）。** 下面这张表是全文的事实基座，与正文冲突时以表为准。
>
> | 项 | 2.0.x 实际做法 |
> |---|---|
> | 壳 | Tauri 2 + Rust（`src/tauri/`），不再有 `electron-builder.yml` / `app.asar` / `win-unpacked/` |
> | 打包 | `npm run build:tauri:bundle` → 产物归集到仓库根 `release/` |
> | 更新清单 | `release/latest.yml`，由 `scripts/lib/latest-manifest.mjs` 组装（`version` + `files[0].{url,sha512,size}` + 顶层 `path`+`sha512`） |
> | 更新源 | `https://wishful-claw.work/downloads/latest.yml`（`tauri.conf.json` 的 `plugins.updater.endpoints[0]`）；官网 `site/` 读同一个文件 |
> | 壳侧更新实现 | `src/tauri/src/updater/`：自己解析清单、`sha512` 校验、起 NSIS 安装器（`/S /UPDATE /R`）。**不挂 `tauri-plugin-updater`**，也没有 minisign `.sig` |
> | 差分 | **做**：`<setup>.exe.blockmap` 与安装包同目录（刀 8 / S-364 + S-365）；客户端块级复用，失败**静默退回全量** |
> | 安装器签名 | Authenticode（安装包本身），与更新清单无关 |
> | 版本序列 | `2.0.{N}` / tag `v2.0.{N}` / 迭代代际 `v4` |
>
> 发布链六件套齐备：`build-tauri.mjs`、`deploy.mjs`、`deploy/installer.mjs`、`lib/latest-manifest.mjs`、
> `updater/manifest.rs`、`lib/blockmap.mjs`。本机 `--bundle` 出包已经验过，`deploy` 已于 2026-12-08 重建并入仓（见下）。
>
> **2026-12-01 补记**：`scripts/deploy.mjs` 当时**不在仓库里**（全盘搜不到，git 历史里也从无提交记录）。
> 2.0.11 首次上线是手工 `scp` 到 `/tmp` 再 `sudo mv` 进 `/data/downloads/wishfulclaw/` 完成的，
> 四件逐件核过 sha512。
>
> **2026-12-08 已解决**：脚本重建并入仓，配置外置到不入库的文件。详见 4.2 节的告示。
> 下文保留作历史记录 —— 那个「为什么它从未入仓」的判别仍值得知道：
> 原写「`.gitignore` 也没排除它」是错的，实测 `git check-ignore -v scripts/deploy.mjs`
> 命中 `.gitignore` 的 `scripts/*` 白名单规则；它从未入过库，不是「被人删了」，
> 而是从来没写进来过。1.x 时代反复 `node scripts/deploy.mjs installer` 能跑，
> 是因为文件只存在于开发机磁盘。

> 「老大确认迭代完结」→「GitHub Release 上线」的完整流程。
> **本文件是收尾流程的唯一权威**；`AGENTS.md` 只保留触发条件与指向，不再维护副本。
> 迭代内的开发流程（六阶段、提交节奏、分支策略）见 `docs/dev-workflow.md`。
>
> ⚠️ **本文只覆盖「发版」这一段**。代码从上游进本仓走的是同步链路，
> 见 [upstream-sync.md](upstream-sync.md)。两者关系：**同步负责把内容弄进 `main`，
> 本文负责把 `main` 变成一次线上发布。**
> 本仓不产功能，正常情况下收尾前 `git rev-parse main^{tree}` 应已等于 `sync^{tree}`。

---

## 一、触发条件

**迭代是否完结由用户确认，且由用户手动发起**（原话口径："进行 xxx 迭代收尾"）。

- Agent **不得自行判定**迭代完成，也**不得提前催**收尾
- 收尾时把本迭代各需求 / 各 Plan 的 VERDICT 汇总给用户，由他裁定
- **收尾完成后当前会话结束**：下个会话继续在 `sync` 上同步上游最新版本（见第八节）

## 二、版本规则

迭代编号与产品版本是**两条独立序列**：`v4-iter-{M}` 只是迭代编号，不是产品主版本号，对外版本与之无关。

**迭代代际与产品主版本对齐**（2026-10-21 定）：`v1` = MVP 迭代 1~15，`v2` = MVP v2 迭代 1~40（止于 `v1.0.0` 转正），`v3` = 正式版 `1.x`。**换代际的判据是产品主版本进位** —— 产品进 `2.x` 即开 `v4`（`dev/v4-iter-1`、`dev/v4-iter-2`…）。序号格式**不补零**（`v4-iter-1`，不写 `v4-iter-01`），与历史保持同一格式。

**产品版本跟随上游**：同步到上游 `vX.Y.Z`，本仓就是 `X.Y.Z`，Git tag 为 `vX.Y.Z`。

本仓**不再自己决定版本号**。上游连开几轮而本仓只同步一次时，发的是**这次同步到的号**，
中间跳过的号不补发 —— 例如本仓从 `2.0.16` 直接跳到 `2.0.20` 是正常的。

写号这一步由同步链路完成（见 `docs/version-follow-upstream.md`），**不是收尾时手工升**。
收尾时只需用 `node scripts/check-version.mjs` 确认九处已是上游号。

**2.0.0 是断代全量升级**（壳从 Electron 换成 Tauri 2，安装布局、AUMID、数据目录全面变），1.x → 2.0 不做增量升级路径，装 2.0 是全量包。

> ⚠️ **「全量」指安装包形式，不是「让用户先卸了再装」。** 2.0.18 起用户数据目录沿用 `.wishful-claw`，
> 卸载重装会连数据一起清掉 —— 这条路径**不要**再推荐给用户。
> 正确做法：**直接装新版**，装完让应用内的 agent 去卸载旧版，卸载器只清程序、不动数据目录。
> 相关约束写在安装器卸载段（`check-sync-anchors.mjs` 的锚点会守住它）。

**版本号已由同步链路写成上游号，这里只做校验**：

```bash
node scripts/check-version.mjs   # 九处一致，且等于上游 tag
```

> 仍需要手工改号的情形（本仓单独修复）尚未定案 —— 四段号被 Cargo 拒绝、
> 预发布标签被更新器判为降级，两条路都堵。见 `docs/version-follow-upstream.md` 第五节。

它按锚点改这六份文件：

| 文件 | 位置 |
|---|---|
| `package.json` | 顶层 `"version"` |
| `package-lock.json` | 顶层**和** `packages[""]`（两处，漏了 `npm ci` 会报版本不匹配） |
| `src/tauri/tauri.conf.json` | 顶层 `"version"`（安装包文件名与安装目录都用它） |
| `src/tauri/Cargo.toml` | `[package].version`（壳侧更新 UA 里的版本也取它） |
| `src/tauri/Cargo.lock` | 本包那一条（cargo 顺手写，但要核） |
| `src/tauri/nsis/installer.nsi` | `!define VERSION` + `VERSIONWITHBUILD`（差分留包的文件名就是这个版本） |

**前端产物里 bake 的那一份不在表里** —— 它由构建生成：改完版本直接 `npm run build:tauri:bundle`，
`node scripts/check-version.mjs` 会拿它和上面六份对齐，不一致就红。
任一处找不到锚点，脚本**整批失败并指明是哪一处**，不留半改状态。

另加 `docs/PROGRESS.md` 总览表格新增一行（见第五节）。

扫旧版本号找遗漏的口径：

```
全仓搜 2.0.NN，排除 node_modules / out / release / dist / .git / src/tauri/target
```

逐条判断是**真版本引用**还是**历史文档 / 测试样本**——后者不要动。已知两处「看着像但不是」：

- `src/shared/browser-plugin.ts` 的 UA 注释
- `tests/browser-user-agent/program.ts` 里的 UA 样本

## 三、收尾步骤（git）

```powershell
# 0. 校验版本号已是上游号（由同步链路写入，不手工升）+ 写好进度文档（见第五节）
#    {M} = 迭代序号（v4 起从 1 计）　版本号 = 本次同步到的上游号 —— 两条序列，别混用
node scripts/check-version.mjs

# 1. 把内容弄进 main —— 走同步链路，不要手工 merge
git switch sync
npm run sync:upstream -- <上游 tag>     # 已同步过则跳过这步
npm run sync:publish                    # 树搬到 main，父提交只有 main 自己

# 2. 打 tag（annotated；message 格式见 4.3「tag message 口径」）
git tag -a v2.0.{N} -m "v4-iter-{M}: {亮点1 + 亮点2 + 亮点3} - 验证通过"

# 3. 推送远程
#    ❗ tag 必须点名推，永远不要用 git push --tags（原因见下方警告）
git push origin main
git push origin v2.0.{N}

# 3b. 【推送前必查】本地哪些 tag 会跟上游历史一起被推出去
#     预期：空；一旦出现 tag 名就说明有个指向上游历史的 tag 混进来了
foreach ($t in (git tag -l)) { $s = git rev-list -n1 $t; git merge-base --is-ancestor $s main; if ($LASTEXITCODE -ne 0) { "危险: $t" } }
```

> **1.x 时代的收尾是 `git checkout main` + `git merge dev/v4-iter-{M} --no-ff`。2.0 起不行了。**
> `main` 由 `sync:publish` 用 `git commit-tree` 整棵生成，父提交只有 `main` 自己 ——
> 目的是**一个字节的上游历史都不带上去**。手工往 `main` 上 merge 迭代分支会把上游提交
> 一起拖进去，等于公开私有仓。同理，**开发提交一律落在 `sync` 上，不要落在 `main`** ——
> 下一次 `sync:publish` 会用 `sync` 的树整体覆盖它。

> ⛔ **禁止 `git push --tags`。** 本地可能残留**指向上游历史、不在 `main` 祖先链上**的 tag。
> `--tags` 会把它们和它们带的上游提交一起推上 GitHub，等于把私仓历史泄露到公开仓。
> **只能点名推当次版本那一个 tag**，推完用 `git ls-remote --tags origin` 核对。
> 2026-12-09 已清理过一批（`v2.0.13`~`v2.0.16`、`v2.0.19`、`v2.0.20` 与 11 个 `work-*`），
> 现在本地 61 个 tag 全部指向公开历史。用上面 3b 的自检保持这个状态。
>
> 本仓 `v2.1.0`~`v2.11.0` 是**本项目 v2 时期（2026-07~08）的历史 tag**，都在 main 祖先链上，与本条无关 ——
> 别把「本地 tag 里有 2.1.0 但当前是 2.0.18」当成异常，那是壳换代前的老序列。

> 起点映射：`v3-iter-1` ↔ `v1.0.1`；**改壳那一次（`2.0.0`）开了 `v4`**。产品版本断了代，迭代序号也跟着重起 —— 两条序列各走各的，不要拿一个推另一个。

**推送：优先直连，失败再走代理**

```bash
git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 push origin main
```

代理是 Clash Verge（`C:\Program Files\Clash Verge\clash-verge.exe`，端口 `7897`），**平时关着**，直连完全不通时可以自行启用。

**启用分两步，顺序不能颠倒**（2026-12-10 踩过）：

1. **先拉起 GUI**（最小化启动，避免抢焦点）
2. **再打开首页「网络设置 → 系统代理」那个开关**

```powershell
# 第 1 步：拉起 GUI（它会按 verge.yaml 里存的状态盖一次注册表）
Start-Process "C:\Program Files\Clash Verge\clash-verge.exe" -ArgumentList "-m","minimize"
Start-Sleep -Seconds 12
# 第 2 步：在 GUI 里把「系统代理」开关拨到开
```

**省事做法（2026-12-10 实测可行）**：GUI 启动时会按存盘状态自己把系统代理设好 ——
若 `verge.yaml` 里 `enable_system_proxy` 已经是 `true`，则启动 GUI **就等于**完成了第 2 步：
实测把注册表先归 0、再拉起 GUI，18 秒后 `ProxyEnable` 自己变成 `1`、直连也跟到 `200`。
所以想少按一次鼠标，就先确认 yaml 是 `true` 再启动；**顺序反过来不行**
（先开开关再启动 GUI，GUI 会按当时 yaml 的状态盖掉它）。

> ⚠️ **只改注册表充数是个会随时断的假开启**。GUI 的开关状态存在
> `%APPDATA%\io.github.clash-verge-rev.clash-verge-rev\verge.yaml` 的 `enable_system_proxy`，
> 注册表只是它写出来的结果。只把 `ProxyEnable` 改 1，当前确实能出网，但 GUI 仍显示关，
> GUI 下次启动或任意一次切换都会按 yaml 改回去。

**验收看两处**（不要用 `curl -x`，那是强制走代理，永远是假阳性）：

```powershell
# 1) GUI 的存盘状态才是真相
Select-String -Path "$env:APPDATA\io.github.clash-verge-rev.clash-verge-rev\verge.yaml" -Pattern "^enable_system_proxy"   # 要 true
# 2) 不带 -x 也要能出网
curl.exe -s -o NUL -w "%{http_code}\n" -m 15 https://github.com/   # 要 200
```

- ⚠️ **端口在监听 ≠ 代理生效**。开关没开时 7897 照样在听（内核挂着），必须看 `enable_system_proxy` 与**不带 `-x`** 的实际出网
- ⚠️ **git 命令本身可用** `-c http.proxy=...` 显式指定；但**验证代理有没有生效必须不带 `-x`/`-c`**，否则永远是假阳性
- ⚠️ **`fetch` / `ls-remote` 类命令也必须带代理**：`push` 直连失败会快速返回（`Recv failure: Connection was reset`），`fetch` 会**硬等 300s 超时**
- ⚠️ PowerShell 里 git 写 stderr 的正常进度会渲染成红字 `NativeCommandError`，**判断成败只看 `$LASTEXITCODE`**，别信红字

**验证收尾结果**：

```bash
git log --oneline -3        # main 顶部应是一条 chore(sync) 提交，不是 merge commit
git rev-list -n 1 v2.0.{N}  # tag 应指向 main 顶部那条提交
git remote -v               # 确认 remote 是 wishful-73/wishful-claw
git rev-parse 'main^{tree}' 'sync^{tree}'   # 两者应相等：内容全部来自 sync
```

> `git rev-parse v2.0.{N}^{commit}` 在 PowerShell 里会炸（`^` 是转义符），用 `git rev-list -n 1`。
>
> `main` 顶部若出现 merge commit，说明有人手工 merge 了 —— 那条历史里可能带着上游提交，
> 用 `git log main --oneline | Select-String 't3-iter|上游分支名'` 确认，有命中就停下查来源。

## 四、发布（官网是更新源，GitHub 是存档）

> **两个发布面，顺序有讲究**（2026-09-23 调整）：
>
> 1. **官网下载目录**（`https://wishful-claw.work/downloads/`）= app 内自动更新的**唯一源**
>    —— 2.0 起由壳自己查 `downloads/latest.yml`（`src/tauri/tauri.conf.json` 的
>    `plugins.updater.endpoints`）。**漏传 = 所有已装客户端收不到更新** ⇒ **强制项**。
> 2. **GitHub Release**（<https://github.com/wishful-73/wishful-claw>）= **存档** + 「找旧版 / 回滚」
>    入口（官网只放最新版）。**建议做**；不做只影响回滚，不影响更新。
>
> **执行顺序：`4.1 打包` → `4.2 更新下载目录（四件）` → `4.3 建 Release` → `4.4 传资产`。**
> 原流程把「创建 Release」排在打包之前 —— 资产还不存在就先建了 Release，顺序是反的。

### 4.1 打包安装包

```bash
npm run build:tauri:bundle   # AOT Worker → 前端打包 → tauri build（NSIS）→ 归集 + 产 latest.yml
```

典型产物（版本号由 `tauri.conf.json` 的 `version` 决定）：

```
release/WishfulClaw-2.0.{N}-x64-setup.exe
release/WishfulClaw-2.0.{N}-x64-setup.exe.blockmap
release/latest.yml
release/release-notes-2.0.{N}.md          # release-notes/<版本>.md 存在时才有
```

- Tauri 在 target 里写的名字是下划线（`WishfulClaw_2.0.{N}_x64-setup.exe`），归集时统一改成连字符（T-296）；`release/` 里不属于本次构建的旧安装包会被删掉（T-295）
- `latest.yml` 由 `scripts/lib/latest-manifest.mjs` 现场算 `sha512` + `size` 产出，形状仍是 electron-builder 的那一套（`version` / `files[0]` / 顶层 `path`+`sha512` / `releaseDate`）—— 官网下载按钮按这个形状读
- 壳侧的更新源写在 `src/tauri/tauri.conf.json` 的 `plugins.updater.endpoints`（`https://wishful-claw.work/downloads/latest.yml`），**没有 `app-update.yml` 这种东西**了
- 产 `.blockmap`（差分块表，刀 8 / S-364）：`scripts/lib/blockmap.mjs` 现场算，2.0.7 实测 1880 块 / 69 KB。**它必须和安装包一起上传** —— 缺了不会报错，客户端会静默退回全量
- ⚠️ 打包前确认无残留 `WishfulClaw.exe` / `wishful-claw-worker.exe` 进程，否则 `target/release` 下的 exe 被锁，`cargo build` 直接失败
- ⚠️ 本机首次 `--bundle` 前先确认 NSIS 构建链路可用（`npm run build:tauri:nsis` 可单独重打安装包，不重编壳）

### 4.2 上传到官网下载目录（更新源，必做）

**这一步不做，所有客户端就收不到这次更新** —— 官网下载目录就是壳查询的 `latest.yml` 所在。

安装包与版本清单放在**站点目录之外**的下载目录，nginx 以 `/downloads` 映射对外 ——
因为官网静态发布是**整体替换站点目录**（`deploy.mjs` 的 `deploySite`：先把线上目录 `mv` 走，
再把新的 `mv` 进来），资产放站点里会被清掉。

```
/data/downloads/wishfulclaw/                              ← nginx: https://wishful-claw.work/downloads
├── latest.yml                                           ← 壳查更新读它（也是官网下载按钮的数据源）
├── release-notes-2.0.{N}.md                              ← 应用内更新弹窗的说明
├── WishfulClaw-2.0.{N}-x64-setup.exe                     ← 只留当前版
└── WishfulClaw-2.0.{N}-x64-setup.exe.blockmap            ← 只留当前版（缺了差分静默退全量）
```

**四件必须同目录、成套覆盖。** `latest.yml` 里的 `url` / `path` / `releaseNotesFile` 都是相对文件名，updater 与站点
下载按钮一律按「同目录」解析 —— 少任何一个，更新或下载都会 404。块表同理，客户端按
`<清单里的 url>.blockmap` 去拼地址，缺了不报错，只是永远走全量。

> ⚠️ **`latest.yml` 必须实时，不能跟着 `/downloads/` 缓存 7 天**（2026-12-01 补）。
> nginx snippet 里 `/downloads/` 整段是 `expires 7d`，清单被一起带上会让**发版滞后一周**，
> 而症状是「明明发了，客户端说已是最新」。已在 `/etc/nginx/snippets/wishfulclaw-site.conf`
> 单独加了一条精确匹配 `location = /downloads/latest.yml { expires -1; }` —— nginx 的 `=`
> 优先于 `^~`，所以位置放在前缀块之前之后都不影响。改完 `sudo nginx -t && sudo systemctl reload nginx`，
> 再用 `curl -sI` 确认清单是 `cache-control: no-cache`、安装包仍是 `max-age=604800`。
> 原配置备份在同目录 `wishfulclaw-site.conf.bak-20261201`。

`release-notes-2.0.{N}.md` 是**应用内更新弹窗**的正文（S-175 ②）：壳拿到清单后按 `releaseNotesFile` 去清单同目录拉。
文件名不必带版本号，但**必须与清单里写的那个名字完全一致**（当前由 `build-tauri.mjs` 按
`release-notes-<版本>.md` 生成，清单存在就写字段、不存在就不写）—— 两边写错就是永远的 404，而这是个装饰项：
拉不到不挡更新，只会让更新弹窗里少一段说明（`check.rs` 会 `log_line()` 留痕）。内容与 GitHub Release 正文同源，见 4.3。

**保留策略**：

| 文件 | 保留 | 理由 |
|---|---|---|
| `*-setup.exe` | **只留当前版**（老大 2026-09-23 定） | 不攒历史安装包，回滚靠 GitHub Release |
| `*-setup.exe.blockmap` | **只留当前版** | 客户端请求的是「**目标版本**的块表」（`<url>.blockmap`），旧包在用户本地 —— 历史块表没有任何人会读 |
| `latest.yml` | 只留当前版 | 只有一份，覆盖写 |

> 2.0 自刀 8 起**既产 `.blockmap` 也做差分下载**。但服务端的保留策略与 1.x 不一样：
> 1.x 时代攒「最近 5 版 blockmap」是因为 `electron-updater` 会按旧版本去找，**2.0 不需要** ——
> 客户端直接用本地已装的那份安装包重算块，服务端只要给最新一份。

一条命令搞定（上传四件 + 远端归位 + sha512 逐件校验 + 清旧包 + 报证书）：

```bash
node scripts/deploy.mjs installer   # 更新下载目录（四件：exe + blockmap + latest.yml + 更新说明）
node scripts/deploy.mjs site        # 官网自身内容有改动时才发 —— 发版不需要；**默认连带反馈服务**
node scripts/deploy.mjs cert        # 查证书状态
```

> `site` 的完整动作（S-226 起）：构建 → 打包 dist → 上传 → 服务器侧整目录原子替换 →
> **同步反馈服务代码并重启 `wishfulclaw-feedback`** → 抽查五路径（含 `/api/health`）→ 报证书。
> 只发静态站不带服务：`site --no-api`。
> 服务端没装过时同一条命令会顺手建起来（目录、管理口令、systemd 单元、logrotate、备份 cron）；
> nginx 的 `/api/` 片段**不自动改**（改错一个字符整站挂），缺了会明确提示贴哪一段。
>
> ⚠️ **反馈服务同步暂未实现**（2026-12-08 重建时留的缺）：需要口令与 systemd 路径，
> 那些参数同样敏感。现阶段 `site` 会明确提示「跳过服务端同步」，不假装做过。
> 需要时照 `site/feedback/deploy/install.md` 手工做。

> **发版不重建官网**（2026-09-23 定）：站点前端是**运行时**读 `./downloads/latest.yml`，下载按钮
> 与版本号都由此而来，所以只换下载目录里的四件就生效。`installer` 动作**不碰官网**；仅当官网
> 自身内容有改动（文案、备案信息、配图）才另跑 `site`。

发布后立即抽查（这几条也是第六节的核验项）：

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://wishful-claw.work/downloads/latest.yml
curl -s https://wishful-claw.work/downloads/latest.yml | Select-String 'version:'
# 块表必须可达，否则差分静默降级（不会报错，只是每次都全量）
curl -s -o /dev/null -w "%{http_code}\n" https://wishful-claw.work/downloads/WishfulClaw-2.0.{N}-x64-setup.exe.blockmap
# Range 必须可用，否则 diff 直接退全量
curl -s -o /dev/null -w "%{http_code}\n" -r 0-99 https://wishful-claw.work/downloads/WishfulClaw-2.0.{N}-x64-setup.exe
```

> ⚠️ **发完必看这一步的 `✓` 行数（2026-12-08 血的教训）**：`installer` 动作应当出现
> **四条**「上传并校验」。发 2.0.18 时归位段用相对路径判存在性，装好的包与块表被
> 逐件静默 `continue`，只剩 `latest.yml` 到位 —— 线上立刻变成「清单指向 404」，
> 而脚本跑到最后才在抽查那一步报错，前四行 `✓` 全是假的。已修（缺件改为 `exit 1`），
> 但**看到「归位完成」不等于万事大吉，务必核对末尾的抽查与线上 HEAD**。

> ✅ **`deploy.mjs` 已重建并入仓（2026-12-08）**，2.0 三处差异一并做完：
> ① 包名取 `release/` 里唯一那个 `*-setup.exe`，不拼死；② `.blockmap` 必填；
> ③ 清旧件按「各留当前版」（含旧更新说明与旧清单备份）。
>
> **它能入仓的原因：脚本里一丝服务器信息都没有。** 主机、用户、密钥、远端目录
> 全在 `.wishful-claw/deploy.config.json`（该目录被 `.gitignore` 的 `.wishful-*` 通配挡住）。
> 首次使用：
>
> ```powershell
> mkdir .wishful-claw
> Copy-Item scripts/deploy/deploy.config.example.json .wishful-claw/deploy.config.json
> # 把每一项的真实值填上（模板里的中文占位值会被脚本识别并拒绝）
> node scripts/deploy.mjs installer --dry   # 只做本地校验，不连服务器
> ```
>
> 守门的是 `scripts/check-deploy-leak.mjs`（已接 `ci:checks`，`always: true`）：
> 扫描 `scripts/deploy.mjs` 与 `scripts/deploy/**`，命中 **IP 字面量 / 真实域名 /
> 私钥路径 / 远端绝对目录** 即失败。这不是洁癖 —— 脚本里一旦出现真值，它就不能入库，
> 发布链就又退回手工 `scp`（这就是 1.x 的处境，而且没人记得为什么）。
>
> **配置项里有一项容易踩：`sudo`**。多数服务器把 `/data` 下的发布目录给了 root（755），
> 登录用户写不进去。默认 `true`（用 `sudo -n`，不带 `-n` 会卡在密码提示上等到超时）。
> 实测教训：漏了它会在「备份旧清单」那一步以 `Permission denied` 中断 —— 而且是四件传完之后才炸。

#### 4.2.1 1.x 时代的历史块表（仅存档）

1.x 时代服务端要攒「最近 5 版 `.blockmap`」，漏删时得手工补传 —— 那套流程自刀 8 起不再需要：
2.0 客户端用**本地已装的那份**重算块，服务端只留最新一份块表即可（见上面保留策略表）。
本节保留作为历史记录（包括下面那条「Windows 的 `ssh.exe`
吃引号、多行脚本走 base64」的教训，以后手工传文件还用得上）：

```bash
# Windows → 远端传脚本的正确姿势（不用拼多行引号）
# 主机与密钥都在不入库的私有配置里（.wishful-claw/deploy.config.json），
# 也可以用 ~/.ssh/config 里的别名（见 site/feedback/deploy/install.md §0.1）
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
ssh <SSH别名> "echo $b64 | base64 -d | bash"
```

#### 4.2.2 官网统计口径（下载次数 / 访问次数，S-182）

官网的「下载次数」与「访问次数」全部来自 **nginx 日志的定时聚合**（现为每 5 分钟一次）—— **没有后端服务、没有前端埋点**。

**三个日志源（互不重叠，各自去重后相加）**：

| 日志 | 内容 | 对应指标 | nginx 落点 |
|---|---|---|---|
| `/var/log/nginx/access.log` | 页面访问（`/`、`/download`、`/guide`、`*.html`） | **访问次数**（PV） | 默认 |
| `/var/log/nginx/wishfulclaw-clicks.log` | 官网点下载（中转页 `/go`） | 下载次数 · `web_click` | snippet `location = /go` |
| `/var/log/nginx/wishfulclaw-downloads.log` | 安装包被下载 | 下载次数 · `web_download_local`（浏览器）/ `app_update`（updater） | snippet `location ^~ /downloads/` |

- **`/downloads/` 原来是 `access_log off`** —— S-182 起改为记录；`latest.yml`（检查更新）**不计入**。
- **下载的两个来源靠 UA 分**：含 `WishfulClaw-Updater` ⇒ 应用内自动更新，否则 ⇒ 官网点的「本站直链」。
  这个 UA 由壳自己带（`src/tauri/src/updater/mod.rs` 的 `USER_AGENT` = `concat!("WishfulClaw-Updater/", CARGO_PKG_VERSION)`），所以 nginx snippet 的判据要从
  1.x 的 `electron-updater` 换成 `WishfulClaw-Updater` —— **不改就分不出两类下载，app 更新会全部计成网页点击**。
  - ✅ **2026-12-08 已改**：`/usr/local/bin/wishfulclaw-stats.sh:191` 现为
    `tolower(ua) ~ /wishfulclaw-updater|electron-updater|electron-builder/` ——
    **三个都留**，因为 1.x 老客户端还有人在用，摘掉会把它们的历史下载错记成网页点击。
    旧版备份在同目录 `wishfulclaw-stats.sh.bak-before-2.0-ua`。
  - ⚠️ 这项是**服务器侧脚本，不在仓库**。`ci:checks` 抓不到，换服务器时容易漏。
- **中转页 `/go` 不写任何上报代码** —— 页面请求本身就被 nginx 记下。location 里写了 `access_log` 会**覆盖** server 级的 ⇒ `/go` 的请求不会同时进 `access.log`（这是「两源正交」的前提）。

**计数规则**：按「客户端 IP + User-Agent + 文件名」去重，**窗口 1 小时**（实现上按小时桶）。这样并掉浏览器多线程 `Range` 与 updater 的分段请求；代价是 NAT 出口同小时的多人并成 1 次。

**机器人过滤**：UA 为空或含 `bot|spider|crawl|scan|curl|wget|python-requests|zgrab|masscan|headless` 的行不计入，日文件里单独记 `filtered_bots`。

**服务器侧文件**：

```
/etc/nginx/conf.d/wishfulclaw-logs.conf      ← log_format wishfulclaw_dl（log_format 只能在 http 上下文）
/etc/nginx/snippets/wishfulclaw-site.conf    ← /go、/stats.json、/downloads/ 的 access_log
/usr/local/bin/wishfulclaw-stats.sh          ← 聚合脚本（cron 调用，也可手工 sudo 跑）
/data/stats/baseline.json                    ← 冻结的历史累计（含 100 补偿，带 as_of）
/data/stats/summary.json                     ← 对外累计 = baseline + 最近 KEEP_DAYS 天（明细在 .recent）
```

- cron：`*/5 * * * * /usr/local/bin/wishfulclaw-stats.sh >> /var/log/wishfulclaw-stats.log 2>&1`（**追加**一条，不动既有的 stargate 心跳与证书自检两条）。
  - **2026-10-13 由 `25 4 * * *` 改为每 5 分钟** —— 每日一次时页面数字最长滞后近 24 小时（老大反馈「访问次数滞后严重」）。脚本是幂等全量重算，14 天日志合计约 1 MB，5 分钟一轮毫无压力。
- ⚠️ **聚合脚本必须读全部分片，不能只 glob `*.gz`**：logrotate 是 `compress` + **`delaycompress`** ⇒ 最新一份轮转日志是未压缩的 `*.log.1`。原实现只读 `<base>` 与 `<base>.*.gz`，把 `.log.1` **整个漏掉** ⇒ **每天只统计到 00:00~04:25 那一段（约 20%），跨日轮转后那天的日文件永久冻结**。2026-10-13 实测：10-12 记 41，实际 416 条；`clicks` 里 6 次真实点击也被吞掉。修法：遍历 `"$base".[0-9]*`，`.gz` 走 `zcat`、其余 `cat`（用 `if [ -f "$base" ]` 而非 `[ -f ] && cat`，避免撞 `set -e`）。
- **存储只有两个文件**（老大 2026-10-13 定）：`baseline.json`（冻结的历史累计）+ `summary.json`（对外累计）。**不存日文件**。
  - `baseline.json` = `{ as_of, days, downloads, visits, sources, seeded_downloads }`，`as_of` 是**已折叠的最后一天**。
  - `summary.json` = `baseline` + 最近 `KEEP_DAYS` 天，逐字段相加；`days` 也是两段相加；最近几天的明细内嵌在 `summary.recent`（数组，每天一条，含 `sources` / `filtered_bots`）。
  - **滑出窗口的那天直接从 nginx 日志重算后折进 baseline**，不经中间产物 —— 窗口 3 天 < 日志 15 天，那天必然还在日志里。
- **累计下载数带 100 的补偿基线**（老大 2026-10-13 定）：上面那批历史漏计已随 14 天轮转丢失、无法回填，统一加 100 兜底，顺带让页面上「已下载 N 次」（不足 100 不显示）能显出来。**只在 `baseline.json` 首次生成时注入一次**（`SEED_DOWNLOADS=100`），之后就长在 `baseline.downloads` 里、**不每轮再加**（老大二次口径）。`summary.seeded_downloads` 透传该值供报表标注，`sources` 明细保持真实值。
- 聚合**幂等**：每次跑都按**日志内容**重算保留窗口内出现过的每一天；已折叠的天不会再算。
- **保留窗口默认 3 天**（`KEEP_DAYS=3`，今天 + 前 2 天）。实测一次聚合 **221 ms**（2026-10-13）。
  - ⚠️ **窗口起点取「`cutoff`」与「`baseline.as_of` 的次日」二者的较大者** —— 少了这道守卫，放大 `KEEP_DAYS` 回填时窗口会把**已折叠的天**再算一遍，与 baseline **双算**。
  - **折叠区间 = `[as_of + 1, cutoff - 1]`**；放大 `KEEP_DAYS` 时该区间天然为空，不会重复折叠。
  - 服务器时区就是 `Asia/Shanghai`（与 nginx 日志的 `+0800` 一致），`date -d "$((KEEP_DAYS-1)) days ago"` 直接取窗口起点，**不需要 TZ 换算**。
  - **折叠是单向的**：折进 baseline 就回不来。所以「窗口内（3 天）发现的问题」救得回来，超窗就没了 —— 放大 `KEEP_DAYS`（上限 15，= logrotate 的 `rotate 14` 加当前那一份）只扩大**重算**范围，**不能复活已折叠的天**。2026-10-13 实测：`09-26`~`09-28` 是旧脚本（漏读 `.log.1`）留下的低估值，日志已轮转掉，折叠时即固化，**永久无法修正**（那几天 downloads 都是 0，未污染下载数）。
  - 折叠**能自愈**：把 `baseline.as_of` 人为退回一天并扣掉对应数值，跑一次即自动从日志补回（`as_of` / `days` / `visits` 全部复原）—— 2026-10-13 实测过。
- ⚠️ **`/data/stats` 与 `/data/downloads/wishfulclaw` 同理，刻意放站点目录之外** —— `deploy site` 是整目录原子替换，放站点里会被清掉。对外由 `location = /stats.json { alias /data/stats/summary.json; expires -1; }` 提供。
- ⚠️ **这里别用 `add_header Cache-Control`** —— 会吃掉该 location 的安全头（见 snippet 文件头注释），用 `expires -1`。

**本地看报表**：

```bash
node scripts/site-stats.mjs            # 累计 + 最近 7 天
node scripts/site-stats.mjs --days 30
node scripts/site-stats.mjs --json     # 原样打印 summary.json
```

**前端展示**：`site/website/src/lib/site-stats.ts` 拉 `./stats.json`，下载页注脚显示「已下载 N 次」、全站 footer 显示「访问 N 次」。**不足 100 次不显示**（数字从 0 起算，不造假起点）；取不到 JSON 时整段不显示、不报错。

**已知偏差**：数的是「**点击**」（进了中转页），不是「加速站真实传输完成」—— 第三方不回报，这是能拿到的最接近分发量的数。

### 4.3 创建 GitHub Release（存档）

gh CLI 在固定路径 `D:\claw\tools\gh\bin\gh.exe`（**不在 PATH，必须绝对路径**调用）。

```bash
# 这是 GitHub 存档那份（带编号、带校验）。应用内弹窗那份是另一个文件：
# release-notes/<版本>.md，规范见 release-notes/README.md，别拷来拷去（S-374）。
# 先把 notes 写到固定路径：.wishful-claw/notes/release-notes-v<版本>.md（按下面模板写）
/d/claw/tools/gh/bin/gh.exe release create v<版本> \
  --repo wishful-73/wishful-claw \
  --title "v<版本>" \
  --notes-file ".wishful-claw/notes/release-notes-v<版本>.md" \
  release/WishfulClaw-<版本>-x64-setup.exe \
  release/WishfulClaw-<版本>-x64-setup.exe.blockmap \
  release/latest.yml \
  release/release-notes-<版本>.md
```

> **资产必须同一条命令随 `release create` 一起传**（上面那四行），不要先建空 Release 再单独 `upload` ——
> 两步之间建出来的 Release 是空的，谁在那时点进下载页就是 404。

### Release notes 模板（固定）

**基准 = v2.1.1 的写法，后续版本一律照此，不要每版换格式。**

写 notes 前先用 `git log v<上一版>..v<本版> --oneline` 拉一遍本轮的提交（提交粒度已是一个需求一刀，提交标题可直接当素材）。

```markdown
## <版本>（跟随上游 <上游版本>）

{一句话范围概括，本轮的几块内容用「+」连接}。

### 新增能力

- **{功能名}（{编号}）** — {用户视角说明：解决什么问题、怎么用}

### 修复

- {问题现象}（{可选：修复要点}）

### 本仓与上游的差异处理

- {哪几处冲突取本仓、哪几处取上游、为什么}

### 校验

- `npm run ci:checks` N/N 通过
- `node scripts/check-version.mjs` 九处一致：<版本>
- {出包与线上核验结果}

### 已知限制

- {必须让用户知道的限制或不兼容，以及他该做什么}
```

**硬规则**：

- 标题固定 `## <版本>` —— **不写** `v3-iter-{M}` 之类的迭代编号（本仓已无迭代概念），**不加**作者/日期后缀
- 正文第一段是**范围概括**，不是标题的重复
- 小节名固定这四个：`### 新增能力` / `### 修复` / `### 本仓与上游的差异处理` / `### 校验`。不要写「新增」「优化」「其它修复」「验证」这类同义变体
- 条目固定 `- **{名字}（{编号}）** — {说明}`：**编号在括号内跟在名字后面**，不要写成 `- **S-26 名字** —`
- 条目一律写**用户视角**：说清「解决什么问题 / 怎么用」。**不写 commit hash、不写文件路径、不写实现细节**
- 确实需要用户知晓的限制或不兼容，在 `### 校验` **之后**加 `### 已知限制` —— 这是**唯一**允许的可选小节

#### 两个发布面各有各的文案（S-374 起）

**⚠️ 2026-12-07 起改成两份（S-374）。** 下面「一份真源」的旧口径已废弃，保留说明只为讲清为什么改。

两个面的读者不同，一份文案不可能同时合适：

| 面 | 文件 | 读者 | 口径 |
|---|---|---|---|
| GitHub Release 正文（存档） | `.wishful-claw/notes/release-notes-v2.0.{N}.md` | 开发者 / 查旧账 / 回滚 | 带需求编号，带 `### 校验` |
| 官网下载目录（应用内弹窗） | `release-notes/<版本>.md` | **装了软件的普通用户** | **不带编号、不带校验、白话** |

旧做法是「收尾时写的那一份同时喂两个面」，于是弹窗里长出了 `（S-26）` 和
「C# 0 警告 0 错误」—— 用户读不懂，也不需要懂。现在拆成两份，各写各的。

**应用内那份的规范见 [`release-notes/README.md`](../release-notes/README.md)，门禁是
`scripts/check-release-notes.mjs`（已进 `ci:checks` 第七步）。**

`build-tauri.mjs` 仍按「`release-notes/<版本>.md` 存不存在」决定写不写 `releaseNotesFile` 字段 ——
不写是正常状态，不是缺陷：没有文案时弹窗只问「有新版本，要不要装」。

**为什么放清单外**：清单里只写**文件名**（`releaseNotesFile`），正文单独一份。这样清单本身仍然小、可 diff，
说明文档也改得动而不用重算清单的 sha512。

**拉不到就显示空态**：404 / 超时 / 空文档，一律当「没有说明」，只 `log_line()` 留痕 —— **绝不回落显示上一版的说明**。

**上传顺序**：`deploy.mjs installer` 把说明与四件一次打包上传，不存在「清单先到、说明还没到」的空窗。
**若手工分传，说明 md 必须先传、`latest.yml` 后传。**

tag message 与 Release notes 分工：**前者一行亮点摘要，后者完整清单**。

```bash
git tag -a v2.0.{N} -m "v4-iter-{M}: {亮点1 + 亮点2 + 亮点3} - 验证通过"
```

亮点用 ` + ` 连接，取本迭代最值得说的几件事（3~5 个为宜），不写编号、不写「N 项需求」这种计数。

### 4.4 上传资产到 Release（存档）

```bash
# setup.exe + blockmap + latest.yml 必须一起传（更新说明有的话也一起）
/d/claw/tools/gh/bin/gh.exe release upload v2.0.{N} \
  --repo wishful-73/wishful-claw \
  "release/WishfulClaw-2.0.{N}-x64-setup.exe" \
  "release/WishfulClaw-2.0.{N}-x64-setup.exe.blockmap" \
  "release/latest.yml" \
  --clobber
```

**`latest.yml` 是壳检查更新的必需元数据，不能只传 setup.exe。**

> ⚠️ **GitHub 是存档面**：app 内更新走官网（4.2），这里的资产用于「找旧版 / 回滚 / 手动下载」。
> 但**三件都要传全** —— 回滚时那份 `latest.yml` 就是历史版本的清单，缺了说不清那个版本对应哪个包；
> 块表也一并存着，哪天要把某个旧包重新上线当更新源，它是现成的。

## 五、进度文档

收尾时两步：

1. `docs/PROGRESS.md` — 总览表格新增一行（迭代号 + Tag + 日期 + 简述），链接到明细
2. `docs/progress/v4-iter-{M}.md` — 新建明细

明细格式见 `docs/dev-workflow.md`「进度文档结构」。

## 六、发布后核验

**官网侧（更新源，必做）** —— 这一面不过，客户端就收不到更新：

- `downloads/latest.yml` 可达（HTTP 200），且 `version` 与本次发布一致
- `downloads/<安装包名>` 非 404，且名字与清单里 `files[0].url` 逐字一致
- **`downloads/<安装包名>.blockmap` 非 404**（缺了不报错，只是所有人都退全量）
- **Range 可用**：`curl -r 0-99 <安装包 URL>` 返回 **206** 而不是 200（不支持 Range 就只能全量）
- 本地安装包的 sha512 与线上一致（`deploy.mjs` 上传后已自动校验，这里只需确认它没报错）
- 站点下载按钮指向的地址能下到包（与 `latest.yml` 的 `files[0].url` 同源）
- 发了更新说明的话：`downloads/<releaseNotesFile>` 非 404
- **该文件内容是用户口径**（S-374）：无需求编号、无 `### 校验` —— 它原样显示在应用内弹窗里。
  拿不准就跑 `node scripts/check-release-notes.mjs`，本地过了线上才可能对

**GitHub 侧（存档）**：

- main 分支 / tag / Release 三者均到位
- Release 资产齐全且 `state=uploaded`：`setup.exe` + `setup.exe.blockmap` + `latest.yml`
- `latest.yml` 与实际 setup.exe **逐项对上**：`version`、`path`、`files[].url`、`sha512`、`size`
- `latest.yml` 的 `sha512` 与 setup.exe 的**实际 sha512 一致**
- Release 状态：`draft=false`、`prerelease=false`、**是 Latest**（`isLatest=true`）

**端到端**：用低于当前版本的包实际跑一次更新检查（此时更新源是官网），确认进入 `update-available`，
再测下载（进度条 + `sha512` 校验通过）与安装（`/S /UPDATE /R` 静默装完、重启后版本号变了）全流程。

> 核验 gh 输出时注意：`gh release view --json` 直接接 `ConvertFrom-Json` 会被流混入搞坏，**先重定向到临时文件再解析**。

---

## 6.1 推送与发布时踩过的坑（2026-12-10 发 2.1.1 实录）

### push 被中断后的判别

直连 GitHub 会以几种不同面貌失败，**不要看红字，只看 `$LASTEXITCODE` 和远端 SHA**：

| 报错 | 含义 | 转向 |
|---|---|---|
| `RPC failed; curl 55 Send failure: Connection was aborted` | 传了一半被掐 | 先查远端 SHA，确认没成功，再重试 |
| `curl 28 Failed to connect ... after 21087 ms` | 根本连不上 | 上代理 |
| `curl 28 ... Recv failure: Connection was reset` | 被重置 | 上代理 |

**最阴的一种：** 失败后 git 会补一句 `Everything up-to-date` —— 那是它拿**旧**的远程记录比对得出的，
**不代表推成功了**。每次都要用 `git ls-remote origin refs/heads/main` 封条。

### 代理不是开了就行

```powershell
# 1) 看进程：clash-verge-service 在跑不代表端口在听
(Test-NetConnection -ComputerName 127.0.0.1 -Port 7897 -WarningAction SilentlyContinue).TcpTestSucceeded

# 2) 不在听就拉 GUI（-m minimize 最小化启动）
Start-Process "C:\Program Files\Clash Verge\clash-verge.exe" -ArgumentList "-m","minimize"
Start-Sleep -Seconds 12

# 3) 端口通了还不够，必须实测出网
curl.exe -x http://127.0.0.1:7897 -s -o NUL -w "%{http_code}" -m 20 https://github.com/   # 要 200
```

端口 False / True 只说明有没有人听，**000 说明能连上代理但代理出不去**，这两种失败看起来一样但处置不同。

### 关代理：只关 GUI 里的「系统代理」开关，别动进程

发版结束后要让代理失效，**不要去杀 `clash-verge.exe` 或 `clash_verge_service`**：

- GUI 退了，`clash-verge-service` 仍在跑，7897 **仍在听**（2026-12-10 实测）
- 它是 `Automatic` 系统服务，普通权限 `Stop-Process` 静默失败，`sc stop` 要提权弹 UAC
- 网络已经不用它了，杀进程对「代理是否生效」零影响 —— 纯代价

正确做法：关 GUI 首页「网络设置 → 系统代理」那个开关（**不是**退出 GUI，也不是关「代理模式」）。

**判据（2026-12-10 踩过）：`curl -x` 是强制指定代理，压根不看系统开关，拿它验收是假验证。**
真正要确认的是 GUI 的存盘状态已改、且**不带 `-x`** 时行为已变：

```powershell
# 1) GUI 的存盘状态才是真相：必须为 false
Select-String -Path "$env:APPDATA\io.github.clash-verge-rev.clash-verge-rev\verge.yaml" -Pattern "^enable_system_proxy"

# 2) 注册表应已跟着摘掉（可能略有延迟）
(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings').ProxyEnable   # 要 0

# 3) 不带 -x 时的真实行为：能直连就是已绕开代理
curl.exe -s -o NUL -w "%{http_code}\n" -m 8 https://github.com/
```

⚠️ **端口 True 不能当作代理仍生效的证据** —— 开关关掉后 7897 照样在听，内核还挂着。
⚠️ **只改注册表不算关** —— GUI 下次启动会按 `verge.yaml` 把它写回来。
判定一律以 `enable_system_proxy` + 不带 `-x` 的实际行为为准。

### 打 tag 的时位陷阱

`sync:publish` 把树搬到 `main` 后，**当前分支仍是 `sync`**。此时裸跑 `git tag -a v<版本>`，
tag 会指向 **sync 的 HEAD**，而不是 main 顶部 —— 推上去的 Release 就挂错了提交。

```powershell
# 正确：显式绑到 main 顶部
git tag -a v2.1.1 (git rev-parse main) -m "..."
# 验证：两个 SHA 必须相等
git rev-list -n 1 v2.1.1; git rev-parse main
```

### “危险 tag”自检的误报

第 3b 步那个 `foreach` 会把**所有不在 main 祖先链上的 tag** 列出来。
同步时 `git fetch --tags` 从上游拿下来的 tag（`v2.0.13`~`v2.0.20`、`v2.1.0`、`work-*` 共 18 个）全部命中 ——
**这是正常的，它们只存在本地，只要不用 `--tags` 就永远不会被推**。
判别方法：`git ls-remote --tags origin` 确认远端没有同名 tag，然后点名推 `git push origin v2.1.1`。

## 七、清理本地产物

**前提：官网与 GitHub 两个发布面都已完成、第六节核验全部通过。** 发布没成功之前，本地旧产物是**回滚备份**，一个都不能删。

### 7.1 `release/` 只留当前版本

历史安装包（每个 100+ MB）已在 GitHub Release 上，本地留着的唯一价值是回滚，而回滚只需**上一个**版本——攒着就是纯占盘。

核验通过后，只保留当前版本的四个文件：

```
release/WishfulClaw-2.0.{N}-x64-setup.exe
release/WishfulClaw-2.0.{N}-x64-setup.exe.blockmap
release/latest.yml
release/release-notes-2.0.{N}.md        # 有的话
```

清掉更早版本：

```powershell
$keep = '2.0.{N}'   # 换成刚发布的版本号
Get-ChildItem release -File |
  Where-Object { $_.Name -match '^WishfulClaw-\d+\.\d+\.\d+-' -and $_.Name -notlike "*$keep*" } |
  Remove-Item -Force
```

> ⚠️ **正则不许写死具体版本前缀** —— 转正 `1.0.0` 时踩过：写死 `0\.2\.` 的清理**静默失效**（不报错、旧包一直堆着）。
> 一律用 `\d+\.\d+\.\d+`。2.0 多一个坑：Tauri 自己会在 `target/release/bundle/nsis/` 里写下划线名
> （`WishfulClaw_2.0.{N}_x64-setup.exe`），那是构建产物、不在 `release/`，不用管它。

**`src/tauri/target/` 才是 2.0 的大头** —— 一次 `cargo build` 就能吃几十 GB（`release/` 里只有归集后的成品）：

```powershell
# 只清依赖编译产物，下次构建会重建（慢但安全）
Remove-Item src/tauri/target/debug -Recurse -Force -ErrorAction SilentlyContinue
# 彻底清（下次全量编译）
cargo clean --manifest-path src/tauri/Cargo.toml
```

清理后 `release/` 应只剩当前版本相关的东西：

| 保留 | 说明 |
|------|------|
| `WishfulClaw-2.0.{N}-x64-setup.exe` | 当前版安装包（本地回滚用） |
| `latest.yml` | 当前版清单 |
| `release-notes-2.0.{N}.md` | 当前版更新说明（有才留） |

### 7.2 顺带清掉临时验证产物

- **临时编译输出目录** —— 为绕开运行实例锁 dll（`MSB3021` / `MSB3027`）而用 `-p:BaseOutputPath=` 指到工程外的目录（如 `D:\claw\wc-verify*`），**跑完门禁当次就删**，不要跨会话攒着。删前确认没有进程在用那批 dll（dev 实例跑的是 `src/runtime/**/bin/Debug/`，与这些外置目录无关，删了安全）。
- **`.wishful-claw/notes/` 草稿区** —— 一次性探针（`probe-*` / `check-*` / `inspect-*`）**定位完即删**，只留仍有复用价值的（当前版 release notes、审查报告）。**这是草稿区，不是存档区**。

## 八、收尾之后

当前会话结束。下个会话继续在 **`sync` 分支**上同步上游：

```powershell
git switch sync
git fetch --tags upstream
git tag --list "v2.0.*" --sort=-v:refname | Select-Object -First 5   # 看上游有什么新版本
npm run sync:upstream -- <上游 tag>
```

> **不要再从 `main` 拆迭代分支。** 本仓不产功能，`main` 只是 `sync` 树的公开发布快照；
> 新功能在上游长，本仓的动作只有「同步下来 → 裁剪 → 发版」三步。
> 完整链路见 [upstream-sync.md](upstream-sync.md)。
