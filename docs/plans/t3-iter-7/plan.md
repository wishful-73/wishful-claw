# t3-iter-7：清欠与真机验收

> 分支：**`dev/t3-iter-7`**（2026-11-16 从 t3-iter-6 收尾 merge `d4328b7` 切出）
> 状态：**✅ 已收尾**（2026-11-17）—— 出包 **2.0.2**，Tag `work-debt-clearance-20261117`。
> （原写「🔧 进行中」，收口时漏改，2026-12-04 依 `docs/PROGRESS.md` §总览表订正）
> 日期：2026-11-16 →｜新增需求从 **T-336** 起
>
> **目录**：一、为什么开这个迭代｜二、输入清单｜三、主线｜四、明确不做｜五、收口判据

## 一、为什么开这个迭代

t3-iter-6 在 2026-11-16 收尾出包（2.0.1），但它留给这一轮的不是「新功能」，而是**两类欠账**：

1. **八条「代码已改、只差真人按键」**。它们的共同点是自动化证明不了 —— 安装器界面、浮层圆角、快捷键、僵尸终端 —— 只能靠人手点。单据里当时都写着「待真机验收」，这轮把它们逐条验掉、标成事实。
2. **一条时灵时不灵的终端缺陷**。常驻终端二次 `start` 会漏出 `__WC_DONE_<token>__` 与 `$>` 残渣，连跑三次复现，但它**与时序有关**：首跑先等缓冲安定再读，re-type 写完立刻读，撞在 PSReadLine 重绘中间。

第 2 条尤其不能靠「看代码猜修法」。T-304 已经在同一片区域踩过一次 —— 那次的教训是**先拿到可判定的实测事实，再动手**。所以这一轮的第一件事同样是取证。

## 二、输入清单（登记口径）

> **「真机」包含 dev 壳。** 起 dev 跑的是同一套 Rust、同一套 WebView2、同一套 C# 运行时，只有数据目录（`~/.wishful-work-dev`）和版本号不同。
> 所以**验收一律先起 dev 测**，不许拿「等出包」当不测的理由；只有安装器行为（装到哪、版本号、卸载）必须用正式包。
> 各单原写「待下个包真机复测」的，**2.0.2 出包后已统一销账**（t3-iter-8 文档回写）；仍在途的例外各在单状态行里单独写明。

### 2.1 从 t3-iter-6 移交（单留在原目录，不搬）

> 搬走会断掉 changelog 引用（沿用 t3-iter-4 §2.1 的口径）。

| 条目 | 现状 | 卡在哪 |
|---|---|---|
| [T-301](../t3-iter-6/requirements/T-301.md) 安装流程按「首装 / 更新」分流 | ✅ 已验 | 2026-11-16 老大装机确认 |
| [T-323](../t3-iter-6/requirements/T-323.md) 安装器四项（收高度、去边框、品牌图、运行中直接停） | ✅ 已验 | 2026-11-16 老大装机确认 |
| [T-325](../t3-iter-6/requirements/T-325.md) 安装器三页文案各不相同 | ✅ 已验 | 2026-11-16 老大装机确认 |
| [T-328](../t3-iter-6/requirements/T-328.md) 标题栏：删最小化、安装中关闭要能真中止 | ✅ 已验 | 2026-11-16 老大装机确认 |
| [T-307](../t3-iter-6/requirements/T-307.md) 浮层窗口圆角对不上 | ✅ 已验 | 2026-11-16 老大真机确认 |
| [T-309](../t3-iter-6/requirements/T-309.md) 面板分割线命中区太小 | ✅ 已验 | 2026-11-16 老大真机确认 |
| [T-330](../t3-iter-6/requirements/T-330.md) 设置页录不进 `Alt+Space` | ✅ 已修（真机通过 2026-11-17 09:51） | 真根因是 T-338（钩子报 `VK_LMENU` 而我们只认 `VK_MENU`）；T-338 修正后老大 09:51 确认「快捷键已经可以了」 |
| [T-331](../t3-iter-6/requirements/T-331.md) 僵尸终端：旧 PTY 已死但面板仍 `running` | ✅ 已验（T-359 dev CDP 实测：终止点变红、toast 恒 0） | — |

### 2.2 本迭代新增

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-336](requirements/T-336.md) | 常驻终端二次 `start` 漏出 `__WC_DONE_<token>__`：主因是包装字面量被折开且断点字符重复，非仅尾巴截断 | ✅ 已修（真机 0/6 漏出） |
| [T-337](requirements/T-337.md) | `--nsis-only` 只重封安装器却跳过前端与 cargo，会打出「新版本号 + 旧代码」的包 | ✅ 已修（A + C，反证通过） |
| [T-339](requirements/T-339.md) | 常驻终端 tail 残留 `$>` / `$g>`：PSReadLine 半截重绘把提示符 `>` 插进命令头部（T-336 没做完的那一半） | ✅ 已修（五档列宽真机 0 残留，测试 32 条） |
| [T-338](requirements/T-338.md) | 设置页录 `Alt+Space` 仍只录到 `Space`：**真根因是钩子报 `VK_LMENU`(0xA4) 而我们只认 `VK_MENU`(0x12)**，Alt 当场被当主键收尾、捕获模式随之关掉 | ✅ 已修（真机通过 2026-11-17 09:49，日志实证 `捕获结果：Alt+Space`） |
| [T-340](requirements/T-340.md) | 常驻终端削掉用户输出的行尾空格：`/[ \t]+$/gm` 无范围内改全篇，只要出现过一处哨兵就会生效 | ✅ 已修（真机三行空格全保留，测试 37 条） |
| [T-341](requirements/T-341.md) | 编辑工具 miss 时只比首行，而首行恰好是对的 ⇒ 报错信息量为零 | ✅ 已修（报第一个分歧行 + 空白可视化，测试 151 条） |
| [T-342](requirements/T-342.md) | ProtocolLeak 套件在 Windows 检出下必红：raw 字符串拿到 CRLF，期望写死 `\n`（自 T-312 起就红，因 `ci:checks` 不含 C#） | ✅ 已修（`npm test` 127/127） |
| [T-343](requirements/T-343.md) | `reused` 读出来只打日志、没进模型可见输出：同类字段投影丢失第三次（T-304 丢过两个） | ✅ 已修（投影抽成纯函数，36 条断言；2.0.2 出包销账） |
| [T-344](requirements/T-344.md) | `oldText` 只差行尾空白就整体 miss：报错里那两个空格人眼也看不见，模型只能反复重抄（另：缩进少两格会静默改坏） | ✅ 已修（167 条断言；2.0.2 出包销账） |
| [T-345](requirements/T-345.md) | 回显带 `$> ` 残影时整个包装段漏给模型：残影前缀只加在分支 A，`Write-Output ("…` 那支没有 | ✅ 已修（42 条断言；2.0.2 出包销账） |
| [T-346](requirements/T-346.md) | 提示符行里留下假提示符 `>$>`：T-339 的残影判据只覆盖「紧贴包装字面量」的位置 | ✅ 已修（47 条断言；2.0.2 出包销账） |
| [T-347](requirements/T-347.md) | 回执里的 `revision` 与落盘字节对不上：CAS 基准含 BOM、回执 `GetBytes` 不含，`.ps1` 连改两处必报假冲突；`Write` 成功回执压根没有 revision | ✅ 已修（185 条断言；2.0.2 出包销账） |
| [T-348](requirements/T-348.md) | Read 截断/越界/空文件一律不说实话：5000 行文件只回 2000 行却不提还有 3000 行，模型会以为读完了；offset 越界只剩 revision 行，像空文件 | ✅ 已修（196 条断言；2.0.2 出包销账） |
| [T-349](requirements/T-349.md) | `edits[]` 与 `old_string`/`new_string`/`replace_all` 同时给出时静默只认 `edits[]`，回执仍 success —— 有一处没改而模型以为改了 | ✅ 已修（208 条断言；2.0.2 出包销账） |
| [T-350](requirements/T-350.md) | Grep / Glob 参数边界：`limit=0` 回「No matches found.」（明明有匹配）、`context_lines=-1` 输出空行、超上限静默截断不提示 | ✅ 已修（220 条断言；2.0.2 出包销账） |
| [T-351](requirements/T-351.md) | `LS` 对空目录回空字符串（分不清「目录是空的」和「输出被吞了」）；截断文案声称 `first 100` 但实际是按枚举顺序截完再排序 | ✅ 已修（227 条断言；2.0.2 出包销账） |
| [T-352](requirements/T-352.md) | Grep / Glob 自限按**字符**（64K）、工具输出总闸按**字节**（32K）：中文密集匹配实际 96KB 却被上层从中间砍，Grep 的 truncated 提示根本不出现 | ✅ 已修（231 条断言；2.0.2 出包销账） |
| [T-353](requirements/T-353.md) | 记忆工具参数边界静默：`memory_search limit:0` 回「No matching」（实为 FTS 层直接判空）、`limit>50` 静默 clamp；`memory_update` 的 `priority`/`status` enum 一条不查，`status:"archived"` 进库后默认搜不到、召回被降权，回执却说 updated successfully | ✅ 已修（243 条断言；2.0.2 出包销账） |
| [T-354](requirements/T-354.md) | `Bash` 的 `cwd` 不存在时静默换目录（`Directory.Exists` 被当过滤条件用）：命令跑在会话工作目录里，回执 `exitCode:0`；违反 `PathBoundary` 自己写的「绝不静默回退」 | ✅ 已修（249 条断言；2.0.2 出包销账） |
| [T-355](requirements/T-355.md) | T-344 那道「只差行尾空白」的兜底遇到 CRLF 的 `oldText` 完全失效：`TrimEnd` 只剥空格与 Tab、不剥 `\r`，而内容侧已被 `Fold` 剥过；同层的剥行号兜底却是先折叠再比 | ✅ 已修（259 条断言；2.0.2 出包销账） |
| [T-356](requirements/T-356.md) | workbuddy 自动签到在 `95eca6b`「Electron 连根拔除」时随整个 `src/main/` 被删；`e50ad9c`（T-298）还原授权链时只还原了渲染端那半 —— 开关、接口、文案全在，唯独没执行者 | ✅ 已修复（方案 A：Rust 壳内；11 条断言；dev 09:37 验过装上且不误发，发请求需登录账号后观察） |
| [T-357](requirements/T-357.md) | 快速搜索每条应用都是首字母方块：渲染层 `iconDataUrl` 的读取与回落都在（`launcher/main.tsx:299/302`），**后端 `to_json` 从来不填这个字段**；T-175 当时刻意推后 | ✅ 已修（2026-11-17 10:05 真机验：微信/微信输入法带真图标，`syscmd:` 条目按设计不给） |
| [T-358](requirements/T-358.md) | 搜不到 Windows 内置应用（便笺 / 计算器）：索引只扫 `.lnk` 三源，**没枚举 `shell:AppsFolder`**；T-175 当时判「不做」，理由是「UWP 几乎都有 `.lnk` 代理」—— 便笺这类就不成立 | ✅ 已修（2026-11-17 10:10 真机验：枚举 108 条、便笺/计算器可搜可启动、历史置顶；顺手过滤了 GUID 相对路径的卸载器） |
| [T-359](requirements/T-359.md) | 终止的终端每进一次就弹 toast（T-331 的提示半截）：改成**选项卡图标/状态点变红**，不再提示 | ✅ 已修（dev CDP 实测：toast 恒 0、终止点 red-500、45 条断言） |
| [T-360](requirements/T-360.md) | 同一会话出**两条同 id** 的 tab（`terminal:created` 与 `createTab` 抢着加，前者按 `local-agent` 记）：退出时 `find` 到 `local-agent` 判「即关」，把用户自己那条 `local` 一并删掉，停靠栏又自动补一个新空白终端 | ✅ 已修（`upsertTab` + 全 kind 判生死；dev 实测：一条 local、kill 后保留变红、无新终端；45 条断言） |
| [T-361](requirements/T-361.md) | 升级后免费对话要重新登录：T-249 把 pane 的 WebView2 UDF 从 `%LOCALAPPDATA%\com.wishfulwork.desktop` 换成 `<data_dir>/webview`，**旧目录里的登录态没搬**（旧目录最后写 cookie 是 11-11 09:34，比那次提交早 18 分钟） | ✅ 已修（目标 profile 全新时整份接管 Cookies/LocalStorage/IndexedDB，已占用一律不碰；7 条 Rust 断言 + 空数据目录真机验） |
| [T-362](requirements/T-362.md) | 文件树点隐藏文件夹展不开：`list-dir` 不过滤任何条目，而 `IGNORED_DIRS` 命中的目录被 `onClick` 分流去开预览（`tree-item.tsx:122`）⇒ 点展开弹预览、显示个「1」，右键还少半屏；且 `.git` 点不开、`.wishful-work` 点得开，同为隐藏目录行为不一致 | ✅ 已实施（点开头归「显示隐藏文件」开关，默认不列；勾上后 `.git`/`.wishful-work` 能展开；`node_modules`/`build` 仍置灰 opacity 0.4；新增 `test:file-tree-hidden` 32 项断言，门禁 84→85；dev 壳 CDP 实测 23→32 行、展开 4 个子项；SSH 一条未跑，随 SSH 链路需求一起验） |
| [T-363](requirements/T-363.md) | 换壳原型 `experiments/` 早该退役：换壳已完事（跑的就是 `src/tauri/`），结论已落 S-306/S-295；另 `out/` 是 Electron 时代的构建输出（Electron 壳已移除） | ✅ 已完成（`git rm` 65 文件 + 删 1.6 MB；含 target 共腾 ~2.39 GB；`out/` 31.6 MB；文档引用全部改写 + 归档快照不改） |
| [T-364](requirements/T-364.md) | `src/tauri/target` 32.84 GB 只增不减：**`debug` 31.5 GB**（`incremental` 19.6 GB 里同一个 crate 按编译单元 hash 存了 5 份、每份 ≈1.2 GB；`deps` 里 5 份旧 exe+pdb 共 1.3 GB；`.fingerprint` 29 份跨度 12 天），`bundle/nsis` 又堆着 4 个旧安装包（1.0.6×2/2.0.0/2.0.1，148 MB）；而 `scripts/dev-tauri.mjs:291` 每次 `cargo run` 都往 `debug` 里写 | ✅ 已完成（`target` **32.84 GB → 6.89 GB**；A：`[profile.dev] incremental=false` + `debug="line-tables-only"`，pdb **237.5 → 94.2 MB**、首次全量重编 1m37s、连起两次 `wishful-work-*` 指纹 **3→3** 不增；B：`scripts/clean-cargo-junk.mjs` 两轮共删 5,478 项 / 27.9 GB，新增 `--drop-incremental` 整丢 2.03 GB 死增量（含退役 `wishful_claw_shell-*` 765 MB）；C：`clean:target` / `clean:target:apply` / `test:clean-target`（39 项断言）+ `build:tauri:bundle` 收尾自动清（`--skip-clean` 可跳）；门禁 **86/86**） |
| [T-365](requirements/T-365.md) | 终端回显清理的**验收缺口**：T-336 判据 1 假通过（只问「有没有 `__WC_DONE_`」，token 被折行重绘盖掉时字面就过，真正漏出的是 `$wcok`/`$wccode`/`$wcres`/`$LASTEXITCODE` 与 `if (` 半截语法）；T-346 的 ③b 要求真假提示符之间有 `$`，盖不住 `PS …>> echo` 与行中的 ` > echo` | ✅ 已实施（14:48–15:00；早返回放宽 + ③c 不依赖 token 的残段兜底（同行 ≥2 特征才删）+ ③b 的 `$` 改可选；测试 47 → **67 项**；dev 壳渲染层 CDP 实测两帧 `clean:true`、`PS …>>` 剥对、用户自己的 `$LASTEXITCODE` 保留；pty 40 列复跑并入后续终端链） |

## 三、主线

**先取证，再动手；能自动化的先自动化，只能人眼的排在真机轮次。**

1. **T-336 已完**：真实 40 列 pty 落盘原始字节，抓到「字面量被折开 + 断点字符重复」这个真形态（不是尾巴截断），修后漏出 4/6 → 0/6。剩「人眼：面板不再出残渣」待真机确认。
2. **八条真机验收**：按「一次装、一次更新」的顺序，安装器四条一起验（T-301/323/325/328 都在这条路径上，一趟能验四条）。
3. **验完即标事实**：单据状态行改成实际结论，不写「应该没问题」。

## 四、明确不做

- **不动 T-304 已定的哨兵协议**（`echo "__WC_DONE_<token>__:$?"`）。T-336 只修「残渣漏出」，不改判定命令结束的机制。
- **不为验收去改设计**。验收中若发现设计本身有问题，登记新单据，不在验收时顺手改。
- **不把「装包能跑」当成「功能通过」**。装上不等于验过，逐条判据都要有实际观察。

## 五、收口判据

1. T-336 有真实 pty 的复现证据（残渣原文字节），修法针对那个形态，并进回归；
2. 八条移交单据的状态行**全部**与实际一致（通过 / 部分通过 / 仍失败），没有一条写着「待验收」；
3. 仍失败的逐条说明卡在哪、下一步要什么数据；
4. `npm run ci:checks` 全绿；
5. 收尾跑一次 `--nsis-only`，出包能装、能起。
