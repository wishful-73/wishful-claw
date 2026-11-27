# t3-iter-12 裁定与口径流水

> 只记「做了什么决定 + 为什么」。改哪个文件不用记，版本库里有。

## 2026-11-27

- **15:54 开轮**：老大口径「不纠结了，你先开新迭代」（指的是 t3-iter-11 收尾时那次「关代理关不干净」的插曲 —— 事实记一笔：只 `Stop-Process clash-verge` 不保证系统代理开关归零，实测 `ProxyEnable=0 / ProxyServer=127.0.0.1:7897`，内核 `verge-mihomo` 仍在听 7897；真正恢复要靠 GUI 里把「系统代理」开关点掉）。本轮不为此改代码，仍在观察。
- **15:54 基线**：从 main `6a18978` 拉 `dev/t3-iter-12`。上一轮 2.0.7 已收尾：出包 `release/WishfulWork-2.0.7-x64-setup.exe`（37.65 MB）、tag `work-dsh-plugin-runtime-20261127` 已推、`dev/t3-iter-11` 已删。
- **15:54 本轮目标暂缺**：按工作流 §3.1 一轮只装一个目标，老大尚未指定，故 `plan.md` 停在「规划中」，候选列在 §四 第 1 条（A 插件契约面收口 / B Node 按需下载 / C 内存体检）。**目标未定不动代码。**
- **19:05 目标拍板**：老大「开始根据开发工作流推进登记的需求」→ 取候选 A「插件契约面收口」，理由是登记过却一行未动的正是 T-495 / T-496 / T-497 / T-511 刀四，B/C 还卡着前置约束（T-520 需先答 node 缺失时 sidecar 启不启，T-521 需要基线数据）。`plan.md` 状态改 `🔧 进行中`，§四 列出六刀。
- **19:20 刀 1 落地（T-497 甲）**：`registry.ts` 的 `SLOTS` 补 8 个座位名（原 12 → 20，多出 `conversation.input.model.label`，T-497 §三 只列了 7 个但 `composer-plus` 实测也在要它），并逐个挂到真实落点：`InputArea` 的 `conversation.composer.dock` / `conversation.input.dock`、`composer-toolbar` 的模型名位、`SessionConversationPane` 的头部工具位、`workspace-sidebar-items` 的会话行内动作位、`ExtensionPanel` 的 `settings.plugin.item`、`SettingsPage` 的 `settings.section.icon`（页签图标优先用插件自己的，没图标回落 `Puzzle`，不留空洞）。提交 `e46a8bc`。
- **19:45 刀 2 落地（T-497 §六 甲案）**：记账口径改了 —— 新增 `DELIBERATELY_UNPROVIDED_SLOTS` 名单（`plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` / `plugins.detail.section` / `conversation.chat.commandview` / `conversation.user.text.node` / `conversation.hero.options` / `sidebar.right.pane.tab.title`，出处 T-497 §七），命中的**不进未实现账本、不再报 warn**，每名只打一次 `console.debug`。理由：warn 只代表「我们欠着」，有意不做的项挂在面板里当「缺座位」是假账，也永远消不掉。名单放在 `dsh-slot-names.ts`，`client-host.ts` 与 `slot-outlet.tsx` 两处调用点共用同一份。typecheck 三段全过。
