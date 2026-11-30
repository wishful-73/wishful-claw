# t3-iter-12 裁定与口径流水

> 只记「做了什么决定 + 为什么」。改哪个文件不用记，版本库里有。

## 2026-11-27

- **15:54 开轮**：老大口径「不纠结了，你先开新迭代」（指的是 t3-iter-11 收尾时那次「关代理关不干净」的插曲 —— 事实记一笔：只 `Stop-Process clash-verge` 不保证系统代理开关归零，实测 `ProxyEnable=0 / ProxyServer=127.0.0.1:7897`，内核 `verge-mihomo` 仍在听 7897；真正恢复要靠 GUI 里把「系统代理」开关点掉）。本轮不为此改代码，仍在观察。
- **15:54 基线**：从 main `6a18978` 拉 `dev/t3-iter-12`。上一轮 2.0.7 已收尾：出包 `release/WishfulWork-2.0.7-x64-setup.exe`（37.65 MB）、tag `work-dsh-plugin-runtime-20261127` 已推、`dev/t3-iter-11` 已删。
- **15:54 本轮目标暂缺**：按工作流 §3.1 一轮只装一个目标，老大尚未指定，故 `plan.md` 停在「规划中」，候选列在 §四 第 1 条（A 插件契约面收口 / B Node 按需下载 / C 内存体检）。**目标未定不动代码。**
- **19:05 目标拍板**：老大「开始根据开发工作流推进登记的需求」→ 取候选 A「插件契约面收口」，理由是登记过却一行未动的正是 T-495 / T-496 / T-497 / T-511 刀四，B/C 还卡着前置约束（T-520 需先答 node 缺失时 sidecar 启不启，T-521 需要基线数据）。`plan.md` 状态改 `🔧 进行中`，§四 列出六刀。
- **19:20 刀 1 落地（T-497 甲）**：`registry.ts` 的 `SLOTS` 补 8 个座位名（原 12 → 20，多出 `conversation.input.model.label`，T-497 §三 只列了 7 个但 `composer-plus` 实测也在要它），并逐个挂到真实落点：`InputArea` 的 `conversation.composer.dock` / `conversation.input.dock`、`composer-toolbar` 的模型名位、`SessionConversationPane` 的头部工具位、`workspace-sidebar-items` 的会话行内动作位、`ExtensionPanel` 的 `settings.plugin.item`、`SettingsPage` 的 `settings.section.icon`（页签图标优先用插件自己的，没图标回落 `Puzzle`，不留空洞）。提交 `e46a8bc`。
- **19:45 刀 2 落地（T-497 §六 甲案）**：记账口径改了 —— 新增 `DELIBERATELY_UNPROVIDED_SLOTS` 名单（`plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` / `plugins.detail.section` / `conversation.chat.commandview` / `conversation.user.text.node` / `conversation.hero.options` / `sidebar.right.pane.tab.title`，出处 T-497 §七），命中的**不进未实现账本、不再报 warn**，每名只打一次 `console.debug`。理由：warn 只代表「我们欠着」，有意不做的项挂在面板里当「缺座位」是假账，也永远消不掉。名单放在 `dsh-slot-names.ts`，`client-host.ts` 与 `slot-outlet.tsx` 两处调用点共用同一份。typecheck 三段全过。
- **19:55 刀 3 取证（第一轮，只记事实）**：按 T-495 §四「先取证不猜」跑了 dev（CDP 9334 已起）。拿到三条：
  1. **服务拿不到内部快照**：`window.__wcDshClient` 只暴露 `{ loader, capabilities }`，`configForms` / `locale` 不在窗口上，CDP 读不到 `getSnapshot()`——`dsh-config-forms.ts` 的 `preference` 是否只存内存，暂时无法从控制台直接验。
  2. **渲染面嫌疑成立**：设置 → 插件 页整页文本里 `/composer.?plus/i` 为 **false**（全页无任何 composer-plus 字样），`[data-composer-plus-settings]` 与 `[data-settings-section]` 节点数均为 **0**；该页只列出内置插件（Image / Browser …）。
  3. **尚需确认**：该 dev 数据目录（`.wishful-work-dev`）里 composer-plus 到底装没装、启没启——没装的话上面第 2 条什么都不说明。下一步先查扩展清单与启动日志，再决定修哪一层。
- **19:32 刀 3 暂停（环境缺件）**：查 `.wishful-work-dev/extensions` —— **`dsh-composer-plus` 根本没装**（只有 boot-suite / composer-ease / connect-trae / fs / media-desk / todo / dshmarket）。所以「插件页没有它」不算证据。但代码面已静态坐实缺陷：`dsh-config-forms.ts:269` 的 `preference` 是闭包局部变量，`set/unset` 一字不落盘，表单重建必回 `system`。停在这里等测试对象到场，不凭猜改。
- **19:30 改道：老大指定先做内存**（原话「你先找内存优化，现在太晚了，我没空跟你调试，你自己找找到问题就登记文档」）。划出刀 6，登记 `requirements/T-522.md`。
- **19:33 测量工具落地**：`scripts/probes/memory-snapshot.mjs`（只读）。首版口径写错过一次——按父链无脑 DFS，把「我用 shell 起的 dev 壳」算进了运行中客户端那棵树，得到「41 进程 3242 MB」，跟 T-521 要修的错误一模一样。改成「碰到另一个 `wishful-work.exe` 就停」后口径才正确。这个坑已写进脚本注释与单据。
- **19:34 首轮归因（关键事实）**：本机有**四个** WebView2 宿主，只有两个是我们的——`29932`（运行中客户端，895.2 MB）、`1104`（dev 壳，844.8 MB）；另两个是 `SearchHost.exe` 305.4 MB 与 `BingWallpaper.exe` 137.5 MB，与本项目无关。⇒ **没有孤儿进程泄漏**，T-521 基线里的 442.9 MB 自始至终就不是我们的。dev 单实例应用占用 975 MB，细分：gpu-process **303 MB**、renderer **289 MB**（而 JS 堆只 80.9 MB、DOM 350 节点）、browser 161 MB、utility ×3 85 MB。
- **19:35 口径修正回写**：`t3-iter-11/requirements/T-521.md` §一 补记——那份「36 进程 3141 MB」混了两套实例 + 外来宿主，数字以 T-522 §三 为准。
- **21:36 登记 T-524（壁纸下的吸附卡）**：老大报「滚动超过消息不见了，消息会复制一份吸附在聊天窗顶上，这个吸附没有适配背景色，很突兀」。定位到两个来源，**第二处是主因**：① 吸附容器挂 `bg-background`，会被 T-485 那条 76% 规则降到 76%，但它是 `absolute` 浮层，76% 白压在壁纸上仍成实色带；② 它下沿的渐隐遮罩挂 `from-background`，展开成**不透明** `var(--background)`，根本不是 `bg-background` 类 ⇒ 76% 规则完全管不到它，等于再刷一道纯白。这是 T-500 账的翻版（当时顶栏 `bg-background/90` 生成 `.bg-background\/90`，`.bg-background` 匹配不到）。
- **21:45 落地（宿主自有面，不动插件不动气泡）**：给两处各挂宿主类 `.pinned-turn-surface` / `.pinned-turn-fade`，壁纸在场时（`body[data-we-wallpaper]`）一起降到 `color-mix(in srgb, var(--card) 60%, transparent)`，卡片与渐变同源才不断层；用 `--card` 而非 `--background`，因为 `dsh-chat-wallpaper` 会把 `--dsw-alias-bg-base` 改成 transparent（T-501 踩过）。没装插件时两条规则不命中，外观逐字节不变。**60% 是首版值，待老大过目再调**。typecheck 三段全过，`ci:checks` **129/129**。
- **11-28 08:47 登记 T-525（常规消息流也透不出壁纸）**：老大追加「还有常规消息渲染也有这个问题」。dev + CDP 实测拿到根因，**不是比例问题，是门挂错了插件**：我们的 5 组半透规则全挂 `body[data-we-wallpaper]`（dsh-wallpaper-engine 的私有标记），而现用的壁纸来自 `dsh-boot-suite` 的 `dsh-chat-wallpaper` —— 实测 `html class="light dsh-cw-light dsu-lock"`，`body` 上只有 `style="overflow:hidden"`，一条 `data-we-*` 都没有 ⇒ T-485 三条 + T-524 两条命中率为 0，T-524 那次修从来没生效过。
- **11-28 08:52 实测口径**：插件源码只做两件事 —— `html.dsh-cw-*` 类 + 按 dsh 契约把 `--dsw-alias-bg-base` 改成 `transparent`（`client.js:2669/2676`）并清 `body` 底。消息行到根整条链全透明，壳 `bg-[var(--dsw-alias-bg-base)]` 跟着让开；**透不出来的是读我们自有 token（`--background` / `--card` / `--muted`）的面**，插件一律不动它们。
- **11-28 09:05 刀 1 落地（门归宿主）**：新增 `lib/theme/wallpaper-presence.ts`，用 1×1 探针把 `var(--dsw-alias-bg-base)` 求值成真实颜色判 alpha=0，写 `body[data-wc-wallpaper]="on"`；只在 `html`/`body` 属性与 `head` 新增 `<style>` 时重算，不轮询、不认插件名。`main.css` 五组规则换成新门，**旧选择器保留**（壁纸引擎那条链路零风险）。顺带修掉一处真 bug：上一轮给这段加注释时把 `*/` 提前写掉，`body[data-wc-wallpaper] .bg-background` 那条规则被 CSS 解析器连坐丢弃（实测 `.bg-muted`/`.bg-card` 生效、唯独它不生效，就是这条）。
- **11-28 09:10 刀 2 落地（补 muted 面）**：行内代码 / 小徽章的 `bg-muted`（实测 `#eef2f8`，100% 不透明）在壁纸在场时降到 55%；只挂**精确类名**，`bg-muted/35` 的用户气泡不动（本来就 35%，套 55% 反而更实）。实测四档：中栏 0.76 / 卡片 0.68 / 侧栏 0.52 / 行内代码 0.55；关掉壁纸后逐项回到 `rgb(244,247,251)`、`rgb(255,255,255)` 原值，门属性消失。typecheck 三段全过，`ci:checks` **129/129**。**55% 是首版值，待老大过目**。
- **11-30 10:54 老大过目 T-524**：「吸顶那个消息现在是可以的，但是消息后面的条还是有背景 只是透明了一点，我希望这个能更透明一点」⇒ 首版 60% 的问题不是字看不清，而是整条仍是一条可辨认的底。吸附卡只在 `isAgentExecutionActive` 时出现，静态会话滚不出来，改用 CDP 注入同结构模拟节点摆 40 / 25 / 10 三档（截图 `.wishful-work/notes/t524-mock-levels.png`）：40 仍是白带、10 字发浮、25 是那个点。`.pinned-turn-surface` 与 `.pinned-turn-fade` 一并 60% → **25%**（同源不断层）。实测 `surfaceBg = color(srgb 1 1 1 / 0.25)`，`ci:checks` **130/130**。真卡（带缩略图/芯片）待 agent 跑起来时再看。

## 2026-11-30（收尾）

- **14:08 收尾启动**：老大「node 按需下载 我测试不了，现在根据 agents.md 进行收尾迭代吧，我拿去其它电脑安装测试」。T-526 的判据 1/5/6/7 已自动化、判据 2 已端到端实测（§八），不需要人眼；收尾按 AGENTS.md「迭代收尾与发布」走。
- **14:1x 升版本号 2.0.7 → 2.0.8**：五文件六位置全同步（`package.json` / `package-lock.json` 两处 / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` / `installer.nsi` 的 `VERSION` 与 `VERSIONWITHBUILD`）。`package-lock` 里另有两处 `2.0.7` 是 `@types/trusted-types` 与 `proxy-addr` 的版本，**不动**。升完先跑守卫会红在「前端产物 2.0.7」—— 这是对的，出包才重建。
- **14:12 → 14:20 出包**：worker 19.21 MB → sidecar `runtime.mjs` 8168.3 KB（**node.exe 不随包**）→ 前端 152 文件 16.62 MB → cargo `release` 4m28s → NSIS。
  `release/WishfulWork-2.0.8-x64-setup.exe` **15.82 MB**（2.0.7 是 37.65 MB，差的就是那 87.4 MB 随包 node）。
- **14:2x 撞出 T-531**：核对体积时发现免装树 `release/sidecar/` 有 **98.03 MB**，里面躺着 `node.exe`（91,694,408 B，mtime 2026/4/15）。安装包是干净的（否则不可能 15.82 MB），脏的是**归集树**。根因：归集的源是 `target/release/sidecar` —— tauri 逐次**覆盖写**进去、**从不清理**的目录，上一版的 `node.exe` 跟着整棵拷了过来；T-526 刀 1 的清理只做了 `resources/sidecar`（:305）与 `installer.nsi` 的安装段，没管中间目录，`clean-target` 也不管 `release/sidecar/`。修法：归集前 `rmSync(exeDir/sidecar/node.exe)`。为什么删在归集前而不是 :305 附近 —— :305 跑在 tauri build 之前，那时这个目录还是上一版的。
- **14:3x 重封**：本次只改打包脚本、源码与版本号未动，走 `build:tauri:nsis`（复用上一次的 exe 与 dist-renderer，**归集照跑**）。重封后 `sidecar/` **98.03 → 10.59 MB**，`release/` 内 node.exe 反查为空，setup 15.82 MB 未回涨。
- **14:4x 门禁**：`ci:checks` **130/130**（含 `test:rust` 23.3s、`test:clean-target` 0.7s）；版本守卫五处一致 2.0.8（含前端产物）。
- **Tag / 合并**：`work-contract-runtime-20261130`，合并 `--no-ff`。

