# t3-iter-8：dsh 插件体系接入

> 分支：**`dev/t3-iter-8`**（2026-11-17 从 t3-iter-7 收尾 merge `8437fde` 切出）
> 状态：**✅ 已收尾**（2026-11-19）—— 出包 **2.0.3**，Tag `work-dsh-plugins-20261119`，
> 已 merge `--no-ff` 回 main（`6b57fa8`）并 push，迭代分支已删。本迭代未完成的判据逐条在
> 各自需求文档里留痕，移交条款见 [`changelog.md`](./changelog.md) 顶部「迭代收尾」条。
> 日期：2026-11-17 → 2026-11-19｜新增需求从 **T-366** 起
>
> **目录**：一、为什么开这个迭代｜二、输入清单｜三、主线｜四、明确不做｜五、收口判据

## 一、为什么开这个迭代

老大 2026-11-17 16:05 给了明确的目标序列：

> 「我们的第一目标是让 wishful-work 稳定运行起来，目前来说 2.0.0 到现在 2.0.2 都是 wishful-work 上进行开发的，所以我们目标目前来说已经完成第一目标，**第二目标是把 dsh 市场安装接入，并且我们直接运行 dsh 的插件。这个是重中之重**」

- **第一目标**：让 wishful-work 稳定跑起来 —— ✅ 已达成。2.0.0 / 2.0.1 / 2.0.2 三个版本都是在它自己身上开发的，这就是最硬的证据。
- **第二目标**：dsh 插件体系接入 —— **本迭代的全部重量都在这里**。

这条线不是新开的口子，是两笔早就做完技术验证、却一路被移交的账：

| 单据 | 状态 | 它已经证明了什么 |
|---|---|---|
| [T-248](../t3-iter-3/requirements/T-248.md) | ✅ 判定实验已过（A 层 + B 层均可行） | Cordis 容器能在 sidecar 里跑起来；插件注册出的工具就是 MCP 工具形状；自实现的 `fs` 能顶替 dsh 的 `fs`（真写盘跑通） |
| [T-297](../t3-iter-5/requirements/T-297.md) | 🔧 **已裁定 · 待实施**（2026-11-17 落定四个裁定点） | 11 处落点全部查实（含行号）、现有扩展体系只差两根断掉的线 |

**本迭代就是把这两张单变成能跑的东西。**

顺带收掉的还有一笔文档欠账（T-366），详见 §2.2。

## 二、输入清单

### 2.1 dsh 插件体系（本迭代主线）

**目标形态**（老大原话，T-297 §一）：

> 「我需要的是用户自己可以让agent去安装dsh系列的插件，而不是把插件接进来。……后面用户可以自己接新的，或者写一个新的插件直接就用，**不需要发包，不需要重启软件本身**。」

**四个裁定点已落定**（2026-11-17，详见 T-297 §八）：

| 裁定点 | 结论 |
|---|---|
| 1 插件来源 | **(c) 目录 + npm 都支持** |
| 2 安全边界 | 不做白名单/签名/审计；但 `fs`/`subprocess` 必须是我们的实现（带路径沙箱） |
| 3 kind | **(b) 新增 `kind: "cordis"`** |
| 4 市场 `ui` 类 | **(c) 全摆、可装、装完标「已装 · 本壳不生效」** |

**11 处落点**（T-297 §四 方案 A，2026-11-17 已逐点复核，行号未漂）：

| # | 落点 | 改什么 | 性质 |
|---|---|---|---|
| 1 | 新增 `src/host/extensions/extension-js-runtime.ts` | Cordis 容器：按扩展目录 `entry` `await import()`，收集 `tools.register` 与 `systemPrompt.section/append`，缓存「扩展 id → 工具清单」 | 新建 |
| 2 | 新增 `src/host/extensions/extension-js-handlers.ts` | 方法表：`extension-js/list-tools`、`extension-js/call-tool`、`extension-js/reload` | 新建 |
| 3 | `src/sidecar/runtime/registrations.mjs:100` 旁 | 加一行 `Object.assign(runtimeHandlers, extensionJsHandlers)` | 一次 |
| 4 | `src/tauri/src/reverse.rs:540-561` | `extension:execute-js-tool` 的固定失败桩换成真转发到 sidecar | 一次 |
| 5 | `mcp-capability-bridge.ts:31` | 返回值加 `extensions` 数组（与 `servers`/`skills` 平级） | 一次 |
| 6 | `AgentRuntimeUseCapabilityDiscovery.cs:212` | `BuildCapabilitySummaries` 加 `extensions` 分支，产出 `extension-tool:<extId>/<tool>` | 一次 |
| 7 | `AgentRuntimeUseCapabilityExecutor.cs` | `inspect` 照 `:219` 加一支；`call` 照 `:279` 加一支，改名 `extension__<id>__<tool>` | 一次 |
| 8 | `UseCapabilityToolProvider.cs:31-36` | 描述与 `type` 枚举补 `extension-tool` | 一次 |
| 9 | 新增 `src/renderer/src/stores/plugin-market-store.ts` | 拉 dsh 市场清单，本地过滤/排序/分类 | 新建 |
| 10 | 新增 `plugin-market-tab.tsx` | 市场列表 + 详情 + 一键装；每条打「可运行 / 仅 dsh」标签 | 新建 |
| 11 | 安装动作 | 不新写安装器：`npm i` → 收割 → 调**现成** `extension/install-from-folder` | 复用 |

**顺序是硬的**：1~8（执行面）先跑通，9~11（市场面）后做。反过来会先做出一堆点了没反应的按钮。

**必须记牢的五个坑**（T-248 §8.5，全是「源码读不出来、只有跑才知道」）：

1. npm 发布物 ABI ≠ 仓库 HEAD ABI（`tool-todo` 发布版 `inject` 只有 `['tools']`）→ **以装下来的包为准**；
2. `ctx.fs === 我们的实例` 判出来永远是 `false`（cordis 的 Service 有反射包装）→ **判挂载成败只能靠调用记账**；
3. `systemPrompt` 不止 `append`，主力是 `section({name, order, text})`，只实现 `append` 会直接 TypeError；
4. `exec` 必须带 `agent.session.header.cwd`，少一层静默拿 `undefined`，相对路径全错；
5. `FsTarget` 只有 `targetKey` 会报 `cannot read "undefined"`（报错完全不指向真因），`stat` 返回字段是 `type` 不是 `kind`。

### 2.2 验收清算 —— ✅ 已销账（[T-366](requirements/T-366.md)）

老大 2026-11-17 15:58 口径：「文档欠账直接处理了，那是上个迭代收尾欠的，**不需要再去开 dev 测试**」。

19 条单据状态行按 `t3-iter-7/plan.md` 表格里已记的结论回写，连带 `plan.md` 的 13 处「真机待下个包」与 `progress` 接手清单 T-330/T-331 一并改。`changelog.md` 里 11 处同措辞按设计保留（历史日志）。

回写分四类，不硬签：已有真机结论的 2 条、断言级验完随 2.0.2 出包的 13 条、有外部依赖的 1 条（T-356 需登录账号）、确有没跑的一条的 2 条（T-362 的 SSH 文件树、T-365 的 pty 40 列）。

### 2.3 台账自动校验门禁 `test:ledger`（候选）

两份台账 11-17 刚接进工作流，**零校验**：`overview.md` 的 `detail/NN-*` 链接、总览条数与明细是否自洽、detail 里引用的 `文件:符号` 是否还存在、验收账 `👁`/`🤖` 标记与「其中人眼」列合计是否一致 —— 全靠人眼。

台账最怕的不是没有，是烂了还装作准的。**排在 dsh 主线之后**，有余量再做。

### 2.4 知识库对账（候选，需裁定）

`D:\koda\Obsidian\05-WishfulClaw\issues\bugs.md` 里剩 3 条（消息重复投递 / 全局任务无单一事实源 / 插件压缩会话 no-op）+ `改进.md` 剩余条目。前两条落在渠道/全局任务，本仓大概率整块没这代码；第三条 `DbMessageCompactTools.cs` 在主仓。

**等老大给方向**：核「本仓有没有」，还是「主仓的不碰」。

### 2.5 已核实「不用做」

| 项 | 结论 |
|---|---|
| `debug/wishful-claw-shell.exe` + `.pdb` 共 174 MB 无 hash 后缀 | **已消失** —— T-364 的 `clean-cargo-junk.mjs` 清掉了 |
| pty 复用（验收账 D3） | 已签 `✅ dev 2026-11-17`，不再挂账 |

## 三、主线

**先把插件跑起来，再给它装东西的入口。**

1. **T-297 执行面（落点 1~8）**：从 `kind: "cordis"` 放行 + Cordis 容器起，到 `use_capability` 能 `list` / `inspect` / `call` 到插件工具。这一段的成败线是 T-297 判据 5 —— **装第二个插件同样不重启**，证明的是「体系」不是「接线」。
   - **2026-11-17 已实施、真机已验**：判据 1/2/3/5/6/8/9 通过（真实 dsh-todo + dsh-fs 双插件，证据见 T-297 §九）。
   - **判据 4/7 暴出两个硬缺口**，已登记为下面两条，是执行面剩余的全部工作：
     - **[T-367](requirements/T-367.md)**：收割到的 `systemPrompt` 片段**无消费方**（`state.sections` 只写不读），判据 4 实值为「收集了但进不了请求」。
     - **[T-368](requirements/T-368.md)**：插件缺 inject 服务时 cordis **静默 pending**（`fiber.state === 0`），不报错、不出工具、`errors` 也空 —— 比抛异常更难查。
2. **T-297 市场面（落点 9~11）**：[T-370](requirements/T-370.md) —— 面板能翻、能搜、能一键装，装完回到第 1 步的链路里立即可用。
3. **插件安装流水线**（[T-389](requirements/T-389.md)）：把「点安装 → 填 prompt 给 agent」换成宿主自己装 —— 进度、日志、取消、失败回滚。**这一刀之后 48 条 tools 类 + 15 条 skill 类真能装。**
4. **客户端契约**（[T-390](requirements/T-390.md)）：`__ModuleLoader__` 协议 + 9 个平台单例 + 4 个 dsh client 包直用 + 座位名照抄 dsh + React 19→18。**这一刀之后 38 条 ui 类才可能生效。**
5. **市场插件本体**（[T-391](requirements/T-391.md)）：装 `dsh-agent-plugins-market`，让它自己画市场；自制市场页退兜底。
6. **台账门禁**（§2.3）：有余量再做。
7. **知识库对账**（§2.4）：等裁定。

**顺序是硬的**：3 → 4 → 5。先能装（否则没东西可加载）→ 再能活（否则装上也只是个目录）→ 最后才谈「让市场自己画」。反过来做，得到的是一个全是空按钮的市场页。

### 3.1 需求清单（本轮）

| 编号 | 摘要 | 状态 |
|---|---|---|
| [T-366](requirements/T-366.md) | 上一轮 19 条文档欠账回写 | ✅ 完成 |
| [T-367](requirements/T-367.md) | 扩展 `systemPrompt` 片段接通到请求 | ✅ 自动化绿 · 端到端待真机 |
| [T-368](requirements/T-368.md) | 插件缺 inject 服务时如实报错，不静默挂起 | ✅ 判据 1/2/3/4 + 回归全绿 |
| [T-369](requirements/T-369.md) | 扩展清单带 BOM 也要能读 | ✅ 自动化绿（含反向验证） |
| T-297 执行面 | dsh 插件运行时（落点 1~8） | ✅ 判据 1~9 全绿 |
| T-297 市场面 | dsh 市场面板（落点 9~13） | ✅ 9~11 由 [T-371](requirements/T-371.md)（入口+弹窗）+ [T-375](requirements/T-375.md)（放大+GitHub 源）落地；可用性判定由 [T-387](requirements/T-387.md) 落地 |
| [T-371](requirements/T-371.md) | 左侧栏「插件」入口 + 插件中心弹窗 | ✅ 真机判据 1~8 全绿 |
| [T-372](requirements/T-372.md) | 安装器偶尔出现灰色粗框（直角系统边框） | ✅ 欢迎页 12/12 无灰带（改前 ~30% 复现）；三页同一主窗口，进度/完成页待下次真装顺手确认 |
| [T-373](requirements/T-373.md) | 快捷键注册失败要能被看见（Alt+Space 弹系统菜单） | 🔧 实施完成，判据 1/2/5 真机通过，钩子车道手按待验 |
| [T-374](requirements/T-374.md) | 快速搜索的快捷方式图标带 overlay 箭头 | ✅ 真机判据全绿（改解析 `.lnk` 目标） |
| [T-375](requirements/T-375.md) | 插件中心市场页：弹窗放大 + 安装来源要能走 GitHub（照 dsh 的 spec 形式） | ✅ 真机判据 1~6（1120×780，`github:owner/repo` 归一化，27 条只有 repo 的也能装） |
| [T-376](requirements/T-376.md) | 紧凑档工具跑完收起时聊天窗抖动（极简档不复现） | ✅ 已实施（单帧收缩 −305 → −50；展开仍单帧，属面板自身，另议） |
| [T-377](requirements/T-377.md) | 运行中安装：sidecar `node.exe` 漏杀 ⇒ 二次弹框 / 占着重试 | 🔧 实施完成（目录口径 + 确认只弹一次 + 轮询；DLL 重编、门禁 86/86），待出包真机 |
| [T-378](requirements/T-378.md) | sidecar 重启后终端状态不同步：幽灵选项卡不渲染、死终端不自动变红 | 🔧 四刀已实施（断开即标死 + 重连对账 + 快照缺失标死 + 死 tab 提示条；门禁 86/86），待真机杀 sidecar 验收 |
| [T-379](requirements/T-379.md) | dev 壳「秒退」实为 `dev:full` 脚本 `taskkill /T /F` 连坐（日志干净截断、孤儿 `shell.lock`） | 🔧 刀 1+2+3 已实施（日志落盘 `dev-tauri-<日期>.log` + 收尾原因 + 孤儿锁探活清理；启动侧两次实证），待 dev 验退出侧 |
| [T-380](requirements/T-380.md) | **空闲回收把挂着终端的 sidecar 也回收**（只保护 channels）⇒ pty/SSH/MCP 陪葬 | 🔧 刀 1+2 实施完成（`sidecar/activity` 五域聚合 + `activity_is_busy` + 兼容回退；Rust 19/19、门禁 86/86），待真机晾 15 分钟 |
| [T-381](requirements/T-381.md) | **设置里的「日志等级」是装饰品**：`log:write` / `log:read` 在壳侧是空壳 ⇒ 渲染层日志一条都没落盘（T-376 取不到证据的上游） | 🔧 实施完成（`log/level.rs` + `log:write` 真落盘 + env 钉住 + `console.debug` 通道 + **dev 构建一律 debug**；Rust 19/19、门禁 86/86），待 dev 验收（§五 分开写 dev / 打包版） |
| [T-382](requirements/T-382.md) | **市场把 `ui` 类一律标「仅 dsh 可运行」并禁用安装** —— 与「吃下 dsh 全部插件」相反。已通读 dsh 源码，机制是「外壳自己也是插件」：组合包**层** / `root` 座 + 类型声明座位表 / theme token + presenter 投影 / `styles.insert` / guard 白名单 + 缺服务**挂起** | 🔧 子单 383~387 全部实施完，等真机；断线 → [T-388](requirements/T-388.md) |
| [T-383](requirements/T-383.md) | 主题运行时：token 注册表 + 逐 token override 层 + 单点 presenter（弹窗不再各自算） | 🔧 三刀实施完（runtime/presenter 新增 + 主窗接入 + 弹窗镜像；门禁 87/87、单测 46 项），待真机 |
| [T-384](requirements/T-384.md) | 插件样式注入 `styles.insert`，随卸载/崩溃自动撤 | 🔧 核心实施完（registry + 单测 16 项 + dev 口；自动撤已验，**生命周期接线待 T-385**） |
| [T-385](requirements/T-385.md) | 浏览器半运行器：求值 + guard 白名单 + **缺服务改挂起**（修 `dsh-fs` 停摆的真 bug） | 🔧 四刀实施完（host 三档状态 + 求值通道 + 门面 + 客户端宿主流水线；单测 42 项、门禁 92/92），待 dev 真机 |
| [T-386](requirements/T-386.md) | slots 注册表 + 首轮四个座位 + 内置界面迁入（`root` 不许空） | 🔧 实施完（registry / outlet / seat + 四座接线 + 内置 priority=0；单测 14 项、门禁 94/94），待 dev 真机 |
| [T-387](requirements/T-387.md) | 市场可用性按实测判定：解禁安装 + 说真话（三档徽标） | 🔧 实施完（`market-availability.ts` + 三档徽标 + 文案退役；单测 10 项、门禁 93/93），待 dev 真机 |
| [T-388](requirements/T-388.md) | **浏览器半无人装载**：`loadClientPlugin` 全仓无调用方 ⇒ 座位永远空着 | 🔁 方案并入 [T-390](requirements/T-390.md)（三条解析路径保留为取源码实现） |
| [T-389](requirements/T-389.md) | **插件安装流水线**：点「安装」直接跑、出进度条、可取消、失败回滚（推翻 T-371 §四 的「只填草稿」） | 🚧 实施完成，待真机验（判据 3/4） |
| [T-390](requirements/T-390.md) | **客户端契约**：`__ModuleLoader__` 协议 + 平台单例 + 浏览器半装载 + 座位名照抄 dsh | 🚧 实施完成，待真机验（判据 1/2/6/7 要真装一个 ui 插件） |
| [T-391](requirements/T-391.md) | **装市场插件本体**（`dsh-agent-plugins-market`），自制市场页退兜底；判据是「从它里面装一个插件，我们能用」 | 🔧 刀 2 已落；本段又堵三处（`__toESM` 图标 / `/api` 垫片 / 并发叠座位）⇒ **市场插件已在「插件」弹窗里自己画出 141 张套件卡**（T-394 刀 I 补齐座位 props 并落位），缺的是 41 条宿主路由 → [T-392] |
| [T-392](requirements/T-392.md) | **宿主对插件承诺的 API**（`/api/agent-plugins/*` 41 条）：市场插件有脸没数据；跑它的 host 半需整套 dsh 运行时（实测缺 `dsh-session`），所以宿主侧分期补 | 🔧 期 1 + 期 2 已上真机：141 张套件卡、页签行、**从插件自己界面装上→自动启用→概览变绿**；「能用」卡在 ui 插件 ctx 门面缺字段（归 T-390），期 3（mcp/model）未动 |
| [T-393](requirements/T-393.md) | **dsh 插件的「能跑 / 不能跑」分类与验收口径**：成对插件（client `apply` 里 `ctx.remote.$mount`）卡在 host 半要 dsh 运行时（`typert-protocol`/`agents`/`llm`）—— `client-resume-button` 装上不出按钮、`dsh-550c-boot` 不出片头，都是这一条 | ✅ 刀 1（装前分类）+ 刀 2（`$mount` 说话）+ 刀 3（**纯 client 插件真画出来了**：会话 ID 面板，服务+座位+组件 props 三件套齐）；刀 4（服务图清单已出：已有 5 / client 缺口 ~25 / host 缺口 ~78），**刀 5 → 拆成 [T-394](requirements/T-394.md)** |
| [T-394](requirements/T-394.md) | **成对插件跑通的第一刀**：`$mount` 真挂载 + `conversation.input.right` 座位 + 第一个真实宿主能力 `resumeButton/resume`（语义是「把上一句再发一遍」，不是续同一轮） | ✅ 刀 A/B/C/D/E/F **全部真机跑通**：`client-resume-button` 已激活、按钮已显示、**点下去真重发一轮并给 toast 回执**；刀 G（HMR 后不认领旧账本）+ 刀 H（搬 dsh 原版 primitives 64 文件）→ **市场插件在设置页自己画出 141 张套件卡**，占位图标 0；刀 I（座位标准 props `renderSlot` 四条语义 → 市场从设置页底部搬进「插件」弹窗，`dsh-550c-boot` 退出崩溃名单）；刀 J（**从市场真装 `dsh-composer-ease` → 装载 → 功能真生效**：键入 `(` 落成 `()`），撞到 `inputTriggers` 服务与 `settings.general.item` 座位两处缺口 → [T-395] / [T-396]；下一个真样本 → 刀 5（`configForms` / `sidebarRight` / `uiWorkspace`） |

| [T-395](requirements/T-395.md) | **`ctx.inputTriggers` 服务**：插件把 `/`、`@` 补全源注册进我们的输入框（`dsh-composer-ease` 实测 `__DSE_TRIGGER_SOURCES__ = 0`，`needs-missing-service: ['inputTriggers']`） | ✅ 真机验收（判据 1/2/3）：`__DSE_TRIGGER_SOURCES__` = 2，已安装页对 `dsh-composer-ease` 显示「补全源 2 · 菜单未接」（账本 `dsh-input-trigger-ledger` + 面板徽标）；单测 10/10、host 13/13。菜单 UI（候选弹层 + `matchSpace`/`matchEnter`）仍未做，按 §六 另开单 |
| [T-396](requirements/T-396.md) | **`settings.general.item` 座位** + 「未实现座位被静默收下」：插件 `mark('ok')` 但设置页里什么都没有（`__DSE_SETTINGS_SEAT_OK__ === true` 却不见行） | ✅ 真机验收（判据 1/2）：座位 + `onUnimplementedSlot` 记账 + 卸载销账（测试 16/16）；**第三个根因是 `window.React` 缺失**（市场插件按 dsh 形状拿全局 React）—— 补 `installGlobalReactAliases()` + 老式插件补传 `React` 座位后，「便捷输入框」一行与 7 个开关真实出现在主题外观页；剩判据 3（真打字）人眼验、面板展示未做 |
| [T-397](requirements/T-397.md) | **工具层拦住「自杀命令」+ 工具调用审计**：11-18 22:02 我一条单行命令把用户正在跑的正式包 TerminateProcess 了（第三次同类事故，`AGENTS.md:249` 的禁令拦不住） | 🔧 刀 A（gate：`ShellSelfGuard`，分发前 + shell 出口两道）+ 刀 B（`[tool-audit]` 留痕，命中自身另记 warn）已落；单测 40/40、编译 0 警 0 错；**真机判据 7/8 待出包验** |
| [T-398](requirements/T-398.md) | **`/` 与 `@` 的候选弹层**：源已经在（T-395 验过 `__DSE_TRIGGER_SOURCES__ = 2`），但输入框里打 `/` 什么也不弹 —— 服务、源、候选函数都在，就差消费端 | 🟡 刀 A+B+C+D 已落地待验收：`/` 真机验过 ①弹层首条是插件候选 ②上下键移动 ③Esc 关而不吞字 ④点中插件开关行 `onPick` 真生效 ⑤纯文本不弹；`@` 已与文件行合成一张 `FileMenuRow[]`，真机验过 ①空 query 就弹且含插件行 ②上下键 ③回车走 `onPick` 并替换整段 `@query` ④没 `@` 不弹。单测 18/18。**真插件的 `@` 候选还等着 T-392 把插件 HTTP 路由桥过来**（§七） |
| [T-400](requirements/T-400.md) | **插件设置行在「中间宽度」被压塌成竖排**：设置→主题外观里 `dsh-550c-boot` 那一行的标题只剩 44px，右侧控件组占 780 不动（插件自己把 `.dsh550c-row-text` 的 `min-width:220px` 又覆盖成 0，我们内容列 840 正好落在「控件刚挤得下」的窄带里） | 🔧 实施完成：`general` 分支 `max-w-5xl` → `max-w-4xl`（内容列 840 → 712），「登录授权界面」行 text 44 → 712；dev 实测无横向溢出；正式包待验 |
| [T-401](requirements/T-401.md) | **右侧锚点导航不认识插件插进来的设置段落**：`SectionAnchorNav` 只收静态 `GENERAL_ANCHORS`，插件往 `settings.general.item` 插的行既没 `id` 也不进目录，整段成导航盲区（`SlotEntry` 也没有 label，得宿主补契约） | 🔧 实施完成（判据 1/2 已验）：`title`/`label` + 清单名 `pluginName` 三级兜底，每插件只取第一条包 `sec-slot-*` 锚点；dev 导航 6 → 8 条，点击滚到位 + 高亮正确；卸载后消失待 dev 验 |
| [T-399](requirements/T-399.md) | **启动片头晚于主页**：装 `dsh-550c-boot` 后主页先亮、约 1s 后片头才盖上来（主界面在 `i18nReady` 后立刻渲染，插件要等 IPC 清单 + 取 bundle + 求值才 `apply`） | 🔧 实施完成：新增 `BootCurtain`（`z-[9999]` 底色门帘，超时 1200ms 兜底），片头 overlay（`z-index: 2147483000`）天然盖在它之上；顺带修 `startClientPluginLoading` 的 StrictMode 语义（同一个 promise）。dev 时间线已采样：门帘 2356ms → 片头 3156ms → 门帘 3686ms 淡出；正式包待验 |
| [T-402](requirements/T-402.md) | **免费对话应该开独立窗口**：现在它不是窗，是 `content-area.tsx:47` 里 `if (freeChatPageOpen) return <FreeChatPage />` 直接把内容区顶掉，还顺手 `leftSidebarOpen:false`（`ui-store.ts:299`）—— 开着免费对话就看不到聊天、看不到左栏 | 🔧 实施完成（判据 1/2/4 已验）：新增 `free_chat_window.rs`（label `free-chat` 单例）+ `free-chat.html` 入口 + `free-chat:open` 通道；`pane/create.rs` 宿主窗参数化、shim pane id 带宿主前缀；侧栏按钮改装开窗，旧全屏页留作回退。**单例判断不能用 `get_webview_window`**（tauri 2.12.5 的 `is_webview_window` 过滤把它滤掉）⇒ 改走窗口表 `get_window`。判据 3/5/6 与正式包待验 |
| [T-403](requirements/T-403.md) | **设置页里插件画的内容也进卡片**：内置段落都是 `SettingsSection`（`rounded-xl border bg-card/40 p-4`），插件通过 `settings.general.item` 插进来的却是裸控件 —— 用户截图：上面「朗读」有卡、下面 550C / 便捷输入框没有，宽度也无从谈起 | 🔧 实施完成（判据 1/2/3/4/5/7 已验）：`SlotOutlet` 加 `cardEntries`（默认关，只设置页开），与锚点容器合并同一层 div；第一版两列差 64px（`GeneralPanel` 自带 `px-8`），座位外补一层后 648/left449 完全对齐。判据 6（崩溃横条）与拉窗待真机 |
| [T-404](requirements/T-404.md) | **免费对话窗的系统标题栏被系统强调色染成暖米色**：这扇窗是普通窗口，标题栏由 DWM 画，其它界面都是前端自绘纯白；Win11「在标题栏上显示强调色」把它刷成了用户主题色 | 🔧 实施完成，待真机：建窗后 `DwmSetWindowAttribute` 钉死 `CAPTION_COLOR=白` / `TEXT_COLOR=黑` / `BORDER_COLOR=白`，返回值忽略（Win10 返 `E_INVALIDARG`，同 T-307 教训）。`cargo check` 通过。**dev 实测通过**（判据 1/2）：`PrintWindow` 抓图采样 y=4..30 全为 `#FFFFFF`，标题黑字正常；判据 3（改系统强调色）/4（Win10）/5（T-307 回归）待真机 |
| [T-405](requirements/T-405.md) | **停 dev 靠 agent 自己判断「该不该动」**：`AGENTS.md` 只有禁令 + 「唯一例外：我自己起的」，记错一次就是杀掉用户正在测的壳，或者杀掉跑着 agent 自己的那扇壳 | ✅ 已实施并实测：新增 `scripts/stop-dev.mjs` + `npm run dev:stop`，判据只有一条（**exe 完整路径**），再加一道「目标是自己祖先就拒执行」；实测停掉 29620 后正式包 21804 存活、lock 无残留、dev 可重启 |
| [T-406](requirements/T-406.md) | **免费对话的站点 tab 栏要能收起 / 展开**：那一排 tab 常驻 `h-9`，压在别人的网页上「有点出戏」（用户截图）；后续又要求「移入细线即展开」 | ✅ **已验收**（用户 2026-11-19 11:24）：`freeChatTabsCollapsed` 进 `partialize`；收起态 4px 细线，**移入即展开、移出不收回，只有点收起才收**；预览走 `useState` 不写回偏好。CDP 真鼠标五步全 PASS |
| [T-407](requirements/T-407.md) | **插件 host 半最小运行器**：`dsh-composer-ease` 的 `@` 源内部 `fetch('/dsh-composer-ease/words')`，壳只拦 `/api/*` ⇒ 落到 index.html、被插件 `catch` 成 `[]`；`/<包名>/*` 这类**插件私有路由**没人答，功能就静默降级（T-392 §二 A 当时「等吃工具类插件时另立单」，现在就是那个时候） | 🚧 刀 1+2 已落地（2026-11-19 15:55）：cordis 宿主 + 路由表 + `extension-js/http|routes` 通道，`composer-ease` / `550c-boot` / `todo` 转 ready，判据 1/3/4/5 达成；移交：`fs` 服务面、dsh 平台包解析、纯客户端 bundle 注入、判据 2（`@` 出真候选） |
| [T-408](requirements/T-408.md) | **workbuddy 签到判据是 attempt 不是 success**：`lastAttemptDate` 在发请求前就写，失败分支写死「今天不再尝试」⇒ 开机那一瞬网络/续期没好就一败毁一天（用户：8 点后开机应该补签一次） | 🔧 实施完成，单测 14/14：状态分 `lastSuccessDate` / `lastAttemptDate` + `attemptsToday` / `retryAfterMs`，失败 30 分钟退避、当日最多 8 次；旧状态在 `read_state` 里折成 success（不重打）。真机判据 1~6 待 dev/正式包 |
| [T-409](requirements/T-409.md) | **三处全局快捷键默认值各自为政**：快速搜索被 T-197 迁成 `Alt+Shift+Space`（dev）/ `Ctrl+Alt+Space`（包）、剪贴板 `Ctrl+Shift+V`、主窗口干脆一个都不绑；用户要的是 `Alt+Space` / `Alt+V` / `Alt+B` | 🔧 实施完成，单测 567 全绿、`ci:checks` 102/102；dev 真机验过迁移（`Alt+Shift+Space → Alt+Space` 落盘 + 日志留痕，剪贴板自定义键与主窗口 `Alt+B` 未被动）。判据 1/2/3 的「真按出面板」待用户手测（合成按键被 `LLKHF_INJECTED` 过滤） |
| [T-410](requirements/T-410.md) | **内置浏览器「收起右栏 → 截图 → 后端进程全灭、只剩壳」**（同事真机）：右栏收起 ⇒ shim 把 pane 改成 `width:0 height:0` + `hidden`，壳原样 `set_size`，之后 `pane:capture` 在 0×0 的 WebView2 上跑 `Page.captureScreenshot` | 🔧 **护栏已实施并实测**：正常尺寸 `capture 完成 119ms`，零尺寸 `capture 开始` 后永无回执，且 shim 的 `__chain` 串行只挡 reject ⇒ 一次挂死 = 该 pane 永久失能。壳侧尺寸为 0 直接拒（5~11ms），shim 新增 `__sendTimed` 队列超时断链；三件实测全过。**「进程全灭」本机未复现**。**追加 17:2x §10.8**：用户澄清第三现场地址是 `localhost:5273` 这类「端口活着、页面出不来」（C 类），而 §10.2 测的是 A（DNS 失败）/B（TCP 挂起），**C 类未排除且最像「一直卡住」**；C 类在外部 CDP 测不了（`<webview>` 已非 DOM 元素，T-402），需 dev 壳里 agent 实跑。甲/乙 **已落地**：`waitForLoad` 返回 `BrowserLoadOutcome`、`executeBrowserScreenshot` 见 `timeout` 不截并报错、回执追加 `capturedAt (load=…)`；`typecheck:web` 干净，判据 1/2 待 dev 真机。**再追加 17:4x §十一 —— §十 的「C 类」被推翻**：现场图里面板写着 `Invalid browser URL: localhost:5273 (-10)`，那错误页是**我们自己画的**；根因是 `normalizeBrowserUrl` 把 `localhost` 当协议名（`host:port` 撞 `^[a-z][a-z0-9+.-]*:`）⇒ 不补 `https://` ⇒ `hostname` 空串 ⇒ access 判定拒绝 ⇒ `blockNavigation(code:-10)`。C 类**一次导航都没发出过**，与加载/超时无关。第二个断点：`waitForNativePane` 的 `await isPaneReady()`（走无超时的 `__send`）不返回时 `while` 永不迭代，3s deadline 一次都没检查过 ⇒ 工具调用永不结束 = 「截图卡死没反应、进程最后没了」。四处已改：URL 显式协议白名单 + 本机/内网默认 `http`；access 判定入口先归一化；`__send` 默认 20s 超时 + `isPaneReady` 1.5s；renderer 侧 `Promise.race(…,1500ms)` 兜底。**真机已验**：`localhost:5273 → http://localhost:5273/`（无错误页、无加载失败）、`baidu.com → https://www.baidu.com/`（公网仍 https）。队列自愈那条（判据 3）仍需 agent 实跑才能验。**再追加 18:3x §11.6 ——「假图」两版都试了、都否**：甲版问 store 的 `browserLoading`，真机 `storeLoadingDuringNav: false`（detached pane 没监听器）；乙版 shim 记 `isPaneLoading()`，挂起期间一律 `false`（`did-start-loading` 到 5130ms 才来 —— 壳它来自 Tauri `on_page_load(Started)`，`pane/create.rs:136-139`，TCP SYN 无应答走不到）。两版全回退，回执维持 `load=unknown` 不冒充；真修要壳在 `on_navigation` 记 per-pane `inFlight` 并透出到 `pane:nav-state`，留下一迭代 || [T-411](requirements/T-411.md) | **常驻终端的上下键翻历史之后输入像丢了焦点**：`↑` 能翻出上一条命令（按键确实进了 shell），但紧接的 `Backspace` / 字母全无反应，删不掉也改不了；鼠标点一下终端就恢复（用户真机） | 🆕 已登记未开工：`LocalTerminal.tsx:96` 的 `term.focus()` 只在挂载跑一次、:329-351 又补过 `focusIfVisible`（说明焦点有前科）；全渲染层**没有任何 ArrowUp/Down 拦截** ⇒ 翻历史是 shell 自己吃的。三个候选 F1 焦点被抢 / F2 选区与鼠标模式残留 / F3 `readOnly` 翻转；判据 1~6，**判据 2（`document.activeElement` 还是不是 xterm 那个 textarea）是 F1 的正面/反面证据** |
| [T-412](requirements/T-412.md) | **dsh 平台包供给**：市场插件的 25 条 peer（`>=0.2.2-rc.3 <0.3.0-0`）在 dsh 里本来就在宿主 `node_modules`，我们没有 ⇒ `import` 即 `Cannot find package` | 🚧 刀 1+2 已落地（2026-11-19 17:4x）：宿主 vendor `@deepseek-ai/dsh` 一棵树（0.2.2-rc.5 / 672 包）+ `dsh-loader.mjs` 的 resolve hook（扩展自有优先、vendor 回落、不降级）⇒ market 从 `failed` 转 `waiting`，明写缺 `skills, commands`。judge 1 ✅ / 2 ⬜ / 3 🟡 / 4 🟡 / 5 ✅。移交 [T-413](requirements/T-413.md) |
| [T-413](requirements/T-413.md) | **dsh 服务供给：`skills` / `commands` 与 cordis 单实例**：market 的 `apply` 直接 `ctx.skills.registerProvider(...)`；而 `dsh-skill` 的 `SkillService` 依赖 cordis 的 `Service` / `ScopedLayers`，插件 import 到的 cordis 是 vendor 里那份，与宿主 bundle 内那份**同版本不同实例** | 🚧 刀 1+2 已落地（2026-11-19 18:0x）：刀 1 改走「ctx 优先 vendor」（不动打包、无首装空窗）+ 抽 `extension-cordis-loader.ts`；刀 2 `ctx.plugin(vendor SkillRegistry)` 真实现 + `commands` 空壳（不给就连兜底分支都进不去）⇒ **market 转 ready**、工具 `report_market_issue` 可见、reload 后状态一致。判据 1/3/4/5 ✅，判据 2 无适用对象（它不走 `webServer.register`）。移交 `fs` 服务面与市场客户端 UI |
| [T-414](requirements/T-414.md) | **dsh `fs` 服务面：把 vendor 的本地后端挂上**：`dsh-fs` `inject = ['tools','fs','systemPrompt']`，没有 `ctx.fs` 就一直 `waiting fs`；挡住的是「工具类 dsh 插件」这一类 | ✅ 已落地并实测（2026-11-19 19:05）：`provideFsService(ctx)` 挂 `@deepseek-ai/dsh-fs-local` 的 `LocalFileSystem`（拿不到就不 provide，不造假桩）+ 桩补 `systemPrompt.section()` + `createExec` 补 `agent.session.header.cwd`（缺一层就静默拿 `undefined`）。判据 1~5 全 ✅：`dsh-fs` 转 `ready`、`toolCount` 2→5、`read`/`write`/`edit` 真写盘（`Get-Content` 独立复核）。留下的洞：C# 侧 `extension__*` 走 manifest 校验，运行时注册的工具会被判 not found |
| [T-415](requirements/T-415.md) | **运行时工具对模型可用**：`extension__<id>__<tool>` 只认 `extension.Manifest.Tools`，而 dsh 插件的工具是 `apply` 里运行时注册的 ⇒ 工具能看见、调不动 | ✅ 已落地并实测（2026-11-19 19:35）：manifest 未命中时反向请求 `extension-js/list-tools`（带 extensionId），`extensionId + name` 双匹配就转发 `execute-js-tool`，不成立报原错，询问失败不冒充存在。dev 真机真实模型 turn：回复 `line-1: alpha`、工具卡片「查看了 1 个文件」。判据 3（错名字仍 not found）🟡 未真机构造 |
| [T-416](requirements/T-416.md) | **cordis 插件对象的取法**：`await import()` 回的是 ESM namespace，直接塞 `ctx.plugin()` 就是 `invalid plugin … received object`；所有 `export default class Xxx extends Service` 的 dsh 插件都会这样挂 | ✅ 已落地并实测（2026-11-19 19:50）：`pickPluginModule(mod)` 四档（函数 > 自身 apply > default > 原样），`client-resume-button` 从 `failed: invalid plugin` 转 `waiting: 缺 agents`，七个已有插件仍 ready。下一页自然浮出：`agents` 服务面（不给空壳） |
| [T-417](requirements/T-417.md) | **内置浏览器「设备模式」面板被页面盖住**：右上角设备模式（PC / iPhone / Pixel / iPad / 自定义）点开后面板被浏览器主体压住，只剩边缘一条，看不见也点不到 —— 本体是 Radix Popover（`z-50`、portal 到 body），而浏览器主体是**原生 WebView2 子窗口**（T-402 的 `wv-*`），DOM 的 z-index 与它不在同一个坐标系 | ✅ **已实施**（选 A 的第二种写法）：面板不再是浮层，而是**工具栏第二行**（`BrowserDeviceBar` 28px 横排）；工具栏变高 ⇒ pane 被顶下去 ⇒ 壳 `set_bounds` ⇒ 天然不相交。实测（`scripts/probes/t417-device-bar.js`）：第二行 116–144，pane top 117→145，**重叠 0**；判据 1/3/4 ✅，2/5/6 待真机点一轮 |
| [T-419](requirements/T-419.md) | **扩展工具执行器有两份同名类，真正跑的是旧简化版**：`WishfulClaw.Agent.AgentRuntimeExtensionExecutor`（79 行）与 `WishfulClaw.Agent.Modules.Extensions.AgentRuntimeExtensionExecutor`（252 行）同名；两个调用点都在 `namespace WishfulClaw.Agent` 且无 `using ...Modules.Extensions` ⇒ 每次命中旧版，T-414 的「manifest 未命中就问宿主 list-tools」分支从未执行；同时简化版 `CreateJavaScriptToolRequest` 不带 `cwd` ⇒ `dsh-fs` 相对路径必报 `reading 'cwd'` | ✅ 代码已落地：删旧文件、统一留完整版（`context` 放宽为 `IWorkerRequestContext`）、`ExecuteAsync` 新增 `workingFolder` 并写进请求体 `cwd`、两个调用点补 using + 传参；判据 1/2 ✅（只剩一份类、`dotnet build` 0 警告 0 错误），3~6 待 dev 真机 agent 实跑；`ci:checks` 103/103 |
| [T-418](requirements/T-418.md) | **设置页的卡片单位是插件、不是条目**：550C 一个插件插了六行，就被拆成六张各自的卡（T-403 把「一条一卡」当成了规则）；用户要求「一个插件一张卡，多块之间用分隔线」，且**不许为插件特判** —— 这是座位渲染的统一规则 | ✅ 已实施 + dev 实测（2026-11-19 17:1x）：`SlotOutlet` 的 `cardEntries` 改成按 `pluginId` 分组，一组一张卡 + `divide-y`（首尾块 padding 归零），锚点 id 挂在卡片上；判据 1/2/3/4/6 全 ✅（六块同一节点 `#sec-slot-settings-general-item-3`、`children=6`、`divide-y`、`slot-registry 17/17`），5（单条插件对照）与 7（正式包）⬜ |

## 四、明确不做

- **不新建第二套「插件」体系**。设置→插件→插件 那套已经在（面板、安装、启停、资产、视图全有），只补执行面两根断线。
- **不做方案 C**（每个插件起独立子进程走 MCP）。自用场景 + Cordis 只有 9 个源文件，进程内跑得动；将来要跑不可信第三方插件时才做。
- **不接 C 层插件**（`tool-goal` / `tool-jobs` / `tool-agent-team`）—— 耦合 dsh 的 `agents`/`goals`/`jobs` 状态机，等于把 loop 交给 dsh。
- **不接 hooks / workflow / 生命周期类插件** —— 不是工具，`tools.register` 这个收割口覆盖不到；**UI slot 例外**：改为我们自建注册表支持（[T-386](requirements/T-386.md)），不再指望从 dsh 侧「接」进来。
- **不自建插件目录站** —— 方向是接上游，不是当上游。
- **不做签名 / 白名单 / 审计** —— 自用场景，做了也是自己审自己。
- **不改历史日志**（`changelog.md` / `dev-feedback.md` 里的「待真机」是当时的事实）。
- **不为验收顺手改设计**。验收中发现问题 → 登记新单。

## 五、收口判据

1. **T-297 判据 1~9 全过**（执行面）：不重启装一个 Cordis 插件 → `list` 看得到、`inspect` 给完整 schema、`call` 真执行且副作用真实发生、`systemPrompt` 片段真进了后续请求、**装第二个同样不重启**、关开关立刻消失、加载异常只坏该扩展、老 `http` 扩展回归不破；
2. **T-297 判据 10~13 全过**（市场面）：市场页非空可按下载量排序、断网给明确错误、一键装的包立即可用、`ui` 类能装且徽标接实测结论（[T-387](requirements/T-387.md) 三档）、上游 `generated` 变化才重拉；
3. T-366 的 19 条没有一条还写着「待真机」，且与 `t3-iter-7/plan.md` 表格逐条一致 —— ✅ 已达成；
4. `npm run ci:checks` 全绿；
5. 收尾出包能装、能起，版本号六处一致。
