# dsh 契约面总账 —— 哪些要做、哪些不做

> 状态：**📋 待老大拍板**（2026-11-26 08:4x）
> 目标：把「缺啥补啥」换成「按产品契约判定」。看完这一份，能回答「还差多少、到哪算接完」。
> 取证方式：扫描已装插件的真实调用（脚本 `.wishful-work/notes/scan-plugin-surface.mjs`，结果 `.wishful-work/notes/plugin-surface.json`），不是凭文档印象。

## 〇、一句话结论

真实调用面里，我们**没实现的有 20 项**（座位 12 + 服务 7 + 事件 1 族）。
按下面的规则过一遍：**该做 6 组、明确不做 9 项、降级观察 5 项。**
不是 20 项都要补 —— 有 9 项补了反而违背我们的产品口径。

## 一、取证

已装插件 8 个（dev 目录，正式目录三份重复）：`dsh-boot-suite`、`dsh-composer-ease`、`dsh-composer-plus`、`dsh-fs`、`dsh-media-desk`、`dsh-todo`、`dshmarket`、`http-legacy`。

真正有调用面的只有 4 个：`dshmarket`（12 座 / 7 服务）、`dsh-composer-plus`（17 座 / 4 服务 / 5 事件）、`dsh-media-desk`（3 座 / 2 服务）、`dsh-composer-ease`（1 座 / 2 服务）。

**一个关键事实**：这些插件对缺失能力**基本都有 `try/catch` 或 `?.` 降级**（`/* best-effort */`、`/* notice is best-effort */`）。缺了**不崩**，只是少一块功能。所以判定标准不是「会不会崩」，而是「这块功能值不值得用我们的界面结构去接」。

## 二、判定规则（以后照这条走，不再逐条救火）

| 层 | 规则 | 推论 |
|---|---|---|
| **座位** | 只接**落在我们已经有的界面结构**上的插入点 | 需要改产品结构才能放下的，一律不做 |
| **服务** | 只给**我们真有这份数据/能力**的 | 没有就如实拒（`inertForm` 那种），**不给假数据** |
| **事件** | 只发**我们真的会产生**的事件 | 不为插件造事件 |

## 三、座位（12 项未实现）

| dsh 座位 | 谁要 | 缺了会怎样 | 判定 | 理由 |
|---|---|---|---|---|
| `conversation.composer.dock` | composer-plus | 输入框上方/下方少一排插件按钮（Shift+Tab、继续…） | **做** | 输入框是我们的结构，落点本来就有 |
| `conversation.input.dock` | composer-plus | 同上，少一排 | **做** | 同上 |
| `conversation.session.header.utilities` | composer-plus | 会话头部少插件按钮 | **做** | 头部工具区我们有 |
| `sidebar.workspaces.session.menu.item` | composer-plus | 会话右键菜单少「复制链接 / 回滚」等项 | **做** | 右键菜单我们有 |
| `sidebar.workspaces.session.row.action` | composer-plus | 会话行上少行内动作 | **做** | 行结构我们有 |
| `settings.plugin.item` | dshmarket | 设置页里少「单个插件一行」的宿主位 | **做** | 「自定义扩展」页正是宿主 |
| `settings.section.icon` | dshmarket | 设置页签没有插件图标 | **做** | 设置页签在，加图标成本低 |
| `conversation.user.text.node` | composer-plus | 用户消息里少「引用 / 消息链接」的渲染位 | 观察 | 价值中等，等真要用再说 |
| `conversation.hero.options` | composer-plus | 空会话首屏少一排选项 | 观察 | 低价值 |
| `sidebar.right.pane.tab.title` | composer-plus | 右栏 tab 少自绘标题 | 不做 | T-478 的 `sidebarRightTabs` 服务已经把标题给了，这是重复面 |
| `plugins.tab` / `settings.plugins.tab` / `plugins.add.actions` / `plugins.detail.section` | dshmarket | 市场想把**自己的界面嵌进我们的插件页** | **不做** | 与口径冲突：市场是独立入口（侧栏），设置页叫「自定义扩展」。嵌进去等于把两种东西混成一页 |
| `conversation.chat.commandview` | dshmarket | 聊天里的命令视图 | 不做 | T-480 §七 已裁定出局 |

补充：`composer-plus` 扫描出的 `chat_archive` / `chat_new` / `chat_read` / `chat_send` / `chat_stop` / `chats_list` 是**误报**（正则吃到了常量名），不是座位。

## 四、服务（7 项未实现）

| 服务 | 谁要 | 用途 | 判定 | 理由 |
|---|---|---|---|---|
| `conversation` | composer-plus | 输入框 focus / notify / notify 提示 | 观察 | 插件全 `try/catch`，缺了只是少提示 |
| `uiWorkspace` | composer-plus | 跳会话 / 打开工作区 | 观察 | 同上（`?.` + catch） |
| `connection` / `llm` | composer-plus / media-desk | 让插件调模型（预测、补全、生成） | **暂不做** | 模型调用要走我们的 provider，不能给插件一条旁路；插件已有降级 |
| `agents` | dshmarket | 市场诊断运行时 | 不做 | 我们给不出「dsh 的 agent 生命周期」真数据，给假就是撒谎 |
| `profileContext` / `desktopProfiles` / `agentDefaultModel` | dshmarket | 市场按环境过滤、显示默认模型 | 不做 | 同上：没有真数据源 |
| `commandUi` | composer-ease | 命令面板 UI 面 | 观察 | 命令通道整体未定（见 §五） |

`webServer` 已由 T-491 换成官方 `@deepseek-ai/dsh-host-webserver`，**不再是缺口**。

## 五、事件与命令通道

| 项 | 现状 | 判定 | 理由 |
|---|---|---|---|
| `agent/created` / `agent/status` / `agent/disposed` / `agent/inbox/inserted` | **我们一次都没发**（全仓无匹配） | **做** | 成本低（本来就有会话状态），收益是 composer-plus 的任务板/子代理状态活过来 |
| `session/event` | 未发 | 观察 | composer-plus 有降级，等有真需求 |
| `command/executed` + `commands.register` | `register` 是空壳 | **暂不做** | 市场只用它做一次 `find-plugin` 跳转，成本 > 收益；等真需要命令面板再接 |

## 六、建议顺序（三刀）

| 刀 | 内容 | 为什么排这里 |
|---|---|---|
| 1 | **T-495**：`configForms` 的 `locale` 表单落盘 | 这不是「缺功能」，是「设了不生效」——bug 优先于功能 |
| 2 | **事件广播** `agent/*` | 成本最低（转发现有 store），收益立竿见影 |
| 3 | **座位 6 个**：`composer.dock` / `input.dock` / `session.header.utilities` / `session.menu.item` / `session.row.action` / `settings.plugin.item` + `settings.section.icon` | 全是往我们已有结构上挂，一刀一个，可独立回滚 |

做完这三刀，「市场 + composer-plus + 壁纸 + boot-suite」这一套日常插件**运行时零 warn、零拒绝**，且每个插件的主要功能都落在真界面上。

## 七、到哪算「接完」

一句可验证的话：

> **已装的这些插件，运行时日志里 0 条 `座位未实现`、0 条服务拒绝，界面上的功能都有真落点。**

**不追的部分**：上游所有其它 key（131 个座位、几十个服务），不主动实现；只有当**某个我们要用的插件**真的需要、且落点在我们结构里时，才登记一张单。

## 八、不做什么

- 不为「补齐上游 API」而实现：没有真实调用方的座位不建。
- 不给假数据（`agents` / `profileContext` / `desktopProfiles` / `agentDefaultModel`）：要么真、要么没有。
- 不把市场嵌进我们的插件页（`plugins.tab` 一族）。
- 不因为这次梳理就顺手改代码：本文件是**账**，动工另开刀。
