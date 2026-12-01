# dsh 插件的写法（宿主契约速查）

> T-481 刀 1。**这份文件给「写插件的人」看 —— 也包括 agent 自己。**
> 上游对照见 [`upstream-baseline.md`](upstream-baseline.md)（座位表全量 131 个 key、版本线），这里只写
> **我们这套壳认什么、给了什么**，每条都指向源码，源码改了这份文件就要跟着改。
>
> 事实源（漂了以源码为准）：
> - 座位表 `src/renderer/src/lib/slots/registry.ts` 的 `SLOTS`
> - 客户端服务 `src/renderer/src/lib/plugins/dsh-client-runtime.ts` 的 `sharedDshServices()`
> - 宿主服务 `src/host/extensions/extension-service-stubs.ts` 的 `HOST_PROVIDED_SERVICES`
> - 平台模块（客户端能 `require` 的）`src/renderer/src/lib/plugins/dsh-platform-modules.ts`
> - 清单解析 `src/host/extensions/extension-manifest-loader.ts`、清单生成 `install-runner.ts:writeExtensionManifest`

## 一、一个插件是什么

一个目录，里面**三样东西各管一件事**：

| 东西 | 谁写 | 管什么 |
|---|---|---|
| `package.json` | 插件作者 | npm 身份：`name` / `version` / `main` / `exports` / `dsh` 字段 |
| `extension.json` | **宿主生成**（安装时写）；手写也行 | 我们的清单：`id` / `entry` / `dshClientEntry` / `tools[]` |
| 代码 | 插件作者 | host 半（Node，cordis 插件）+ client 半（浏览器，UI） |

装在 `<数据根>/extensions/<id>/`（dev 是 `~/.wishful-work-dev/extensions/`，正式包是 `~/.wishful-work/extensions/`）。
`<id>` 由安装来源推出来：npm 包名的 `/` 换成 `-`、去掉 `@`。

**硬件前提**：`extensions.json` 里 `"<id>": { "enabled": true }` 才算启用。缺条目一律算未启用
（`src/host/extensions/extension-enablement.ts:17-27`，T-457 的口径）—— 「装进磁盘」不等于「用户要用它」。

## 二、`package.json` 里我们认的字段

```json
{
  "name": "my-dsh-plugin",
  "version": "1.0.0",
  "description": "一句话说清它干什么",
  "main": "index.js",
  "exports": { "./client": "./lib/client.js" },
  "dsh": {
    "client": { "entry": "./lib/client.js", "inject": ["remote"], "platform": "web" },
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "dependencies": { "@deepseek-ai/cordis": "^4.1.0" }
}
```

| 字段 | 必须 | 含义 |
|---|---|---|
| `name` / `version` | 是 | 包里必须唯一；清单的 `name` / `version` 从这里抄 |
| `main`（或 `exports["."]`） | host 半有代码时 | host 半入口，`require` 到的东西必须是 cordis 插件 |
| `dsh.client.entry` | client 半有代码时 | 浏览器半入口；不写就退到 `exports["./client"]` |
| `dsh.client.inject` / `platform` | 否 | 原样抄进清单，给渲染层判断要不要等依赖 |
| `dsh.bundle.patch` | 否 | cordis 补丁行（多包插件用它把子包一行行装进来）。**不写也能跑**，但 loader 条目 id 会退成 `wishful-ext-<id>-0`（日志：`行 id 没找到`）；想与市场插件完全同形，就带上一个 `cordis.patch.yml` |
| `dependencies` | 否 | 装了 cordis 就用自己的那份，不装回落宿主 vendor |

## 三、`extension.json`（宿主生成，字段含义）

```json
{
  "schemaVersion": 1,
  "id": "my-dsh-plugin",
  "name": "my-dsh-plugin",
  "version": "1.0.0",
  "entry": "./node_modules/my-dsh-plugin/index.js",
  "dshClientEntry": "./node_modules/my-dsh-plugin/lib/client.js",
  "dshClient": { "inject": ["remote"], "platform": "web" },
  "tools": [{ "kind": "cordis", "name": "my_tool", "package": "my-dsh-plugin" }],
  "source": { "kind": "path", "spec": "D:\\work\\my-dsh-plugin" }
}
```

- `entry` / `dshClientEntry` 是**相对扩展目录**的路径，`./` 开头或绝对路径都行（`resolveModule`）；
- `tools[]` 是给面板和 `use_capability` 看的声明；真工具由插件调 `ctx.tools.register` 收割，两边不必逐字对齐；
- `source.kind` 四种：`registry`（npm 名）/ `path`（本地目录）/ `git` / `tarball`。

## 四、host 半：写一个 cordis 插件

入口模块导出 cordis 插件 —— 函数，或带 `apply` 的对象（`pickPluginModule` 认这两种 + `default`）：

```js
// index.js（CommonJS，最省事）
module.exports = {
  name: 'my-plugin',
  inject: ['tools'],          // 缺服务就挂起等待，不报错
  apply(ctx) {
    ctx.tools.register({
      name: 'my_echo',
      description: '把输入原样回显',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      async execute(args) { return { ok: true, echo: args.text } }
    })
  }
}
```

**可以 `inject` 的宿主服务**（`HOST_PROVIDED_SERVICES`，11 个 + `skills` 单独挂）：

| 服务 | 给什么 |
|---|---|
| `tools` | `register({ name, description, parameters, execute })` —— 工具进 `extension-tool:<id>/<名>` |
| `systemPrompt` | `append(text)` —— 拼进 system prompt，装完即生效不重启 |
| `webServer` | 注册 HTTP 路由，扩展自己的 `/xxx` 路径 |
| `sessionProjections` | 会话投影（会话表上多一列） |
| `loader` | loader entry 视图：列出 / 启停已装插件（市场靠它） |
| `commands` | 命令注册（**空壳**，见 T-477：命令目前不会被执行） |
| `desktopProfiles` / `desktopPnpm` | 第三方壳分支标志（市场靠它判「是不是桌面端」） |
| `profileContext` | `installAnchor`：`@deepseek-ai/dsh` 的版本（市场判 `engines.dsh`） |
| `llm` / `agentDefaultModel` | 宿主 LLM 运行时与默认模型 |
| `skills` | 技能注册表（后挂） |

vendor 另有 `credentials` / `connection` / `subprocess`（`extension-vendor-services.ts`）。

## 五、client 半：`window.__ModuleLoader__.load`

dsh 客户端产物的真实形状（`evaluateClientBundle` 只认这个；`factory` 里自己建 `module`）：

```js
window.__ModuleLoader__.load({
  id: 'my-dsh-plugin',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const jsx = require('react/jsx-runtime')

    exports.inject = ['remote']          // 字符串数组，可省
    exports.apply = (ctx) => {
      // ctx.slots.register({ name: '<座位名>', ... }, Component)
      // 返回值是 dispose（壳会调）
    }
    return module.exports
  }
})
```

**能 `require` 的平台模块**（9 个，没登记的会报「壳还没提供 X」）：
`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、
`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、
`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。

**可以 `inject` 的客户端服务**（`sharedDshServices()`）：

| 服务 | 给什么 |
|---|---|
| `locale` | 翻译：`t(ns, key)` / 命名空间注册 |
| `remote` / `remote.<ns>` | 跨插件命名空间挂载与调用 |
| `uiConversation` | 会话 UI 面（只当依赖用；真调成员会抛人话） |
| `inputTriggers` | `/` 与 `@` 补全源（收下，菜单未接） |
| `configForms` | 设置表单（市场自己的 locale 插件也 inject 它） |
| `theme` | `getTheme` / `setTheme` / `overrideTokens` |
| `sidebarRightTabs` / `sidebarRight` | 右侧栏 tab 类型与开关 |
| `shortcuts` | 全局键位注册 |
| `sessions` | 会话快照（数据源由应用层注入） |

## 六、能挂的座位（`SLOTS`，14 个）

| 我们的名字 | dsh 名 | kind | 落点 |
|---|---|---|---|
| `sidebar` | `sidebar` | single | 整块侧栏接管 |
| `sidebar.item` | `sidebar.panellist` | list | 侧栏一个图标项 + 主区面板入口 |
| `sidebar.footer` | `sidebar.footer.action` | list | 侧栏底部动作条 |
| `layout.main` | `main` | list | 主区面板（按 `key` 切换） |
| `chat.frame` | `conversation`（**自造名**） | single | 聊天区外框（上游无此 key） |
| `message.bubble.tail` | `conversation.chat.turnTail` | list | 气泡尾部徽标 / 按钮 |
| `composer.input.left` | `conversation.input.left` | list | 输入框左侧按钮区 |
| `composer.input.right` | `conversation.input.right` | list | 输入框右侧按钮区 |
| `shell.overlay` | `shell.overlay` | list | 全屏浮层（不点穿透） |
| `settings.section` | `settings.section` | list | 设置页里的一段 |
| `plugins.bundle.config` | `plugins.bundle.config` | list | 插件中心的配置区 |
| `sidebar.right.pane.tab` | `sidebar.right.pane.tab` | list | 右侧栏插件 tab 的内容（`key` 与 tab id 配对） |

**注册到不存在的座位名会当场抛**（`registry.ts:355`），这是故意的：静默忽略等于「装好了但什么都没出现」。

**还没实现的座位**（注册会记一条 `座位未实现` 日志，不炸）：`plugins.tab`、`settings.plugins.tab`、
`plugins.add.actions`、`plugins.detail.section`、`settings.section.icon`、`conversation.chat.commandview`
—— 见 [T-480](plans/t3-iter-10/requirements/T-480.md)。

## 七、怎么装、装完在哪

| 谁 | 怎么做 |
|---|---|
| 人 | 设置 → **自定义扩展 → 安装目录**，选插件根目录（T-533 之后，有 `package.json` 的目录走下面那条流水线；老的手写 `extension.json` 照样能装，但拿不到行 id 与座位） |
| agent | 工具 `ExtensionInstall({ path })` —— 同一条流水线，装 → 启用 → 重载 → 回工具名，一条龙 |
| 市场 | npm 包名 / GitHub 仓库（**装不了本地目录**，这是市场自身的能力边界） |

**三条路落地是同一本账**：都走 `extension-js/install-from-spec` → 装进 `extensions/<id>` → 写 profile 的 `dependency` + 建链接。
所以**装完一律去「插件市场 → 已安装」里看、在那儿启停**（`isMarketManaged` 的判据就是「在不在 profile `dependencies` 里」）。
「自定义扩展」页只列不在那本账里的东西（老格式 / 手工拷入的），看不到刚装好的 dsh 插件是正常的，不是装丢了。

预检拦的东西：清单缺失或不是对象、`id` 与目录撞车、`entry` 指向不存在的文件、包里没有 `package.json`。

## 八、坑（都是踩过的）

1. **写 BOM 的 JSON 会解析失败** —— 宿主只跳一个已知 BOM 前缀，其余语法错照报。别用 PowerShell 5.1 的 `Set-Content -Encoding UTF8` 写清单。
2. **`id` 撞车 = 装不上**：`id` 从包名推，改包名等于换插件。
3. **client 半的 `id` 可以与包名不同**，但必须能被 `samePluginIdentity` 认成同一个（`@a/b` ≡ `a-b`），否则重载会判「没注册任何模块」。
4. **`settings.section.icon` 这类座位声明了就必须真画** —— 市场见到座位声明会关掉自己的兜底图标。
5. **`commands.register` 是空壳**：别指望命令被执行（T-477 已改判不做，等「插件命令通道」单）。
6. **`extensions.json` 只有显式 `enabled: true` 才算启用**；装完不启用 = 工具不进表、座位不出现、提示词不注入。
7. **host 半起不来时静默**：`ensureRuntime` 失败只记状态，`list-tools` 里看到 `status: 'failed'` 才是线索（`extension-runtime-status.ts`）。
8. **引资源只能写相对路径，别用 `/` 开头**（T-473 定下的口径）：宿主靠 `<base href="http://127.0.0.1:PORT/">` 把插件的相对 URL 送到本机 HTTP 出口（`client-plugin-boot.ts:83`），而 `<base>` 按 HTML 标准只接管**相对** URL。
   - 对：`media-desk/assets/hills.jpg`、`./cover.png`
   - 错：`/media-desk/assets/hills.jpg`、`url(/pkg-x/cover.png)` —— 会被解析成页面 origin：dev 下 Vite SPA fallback 回 200 `text/html`（假成功、图照样破），正式包下 `tauri.localhost` 直接 404。
   - 市场能通是因为它先剥了前缀：`api()` 里 `new URL(path.replace(/^\/+/, ''), document.baseURI)` —— 剥完就是相对路径，才吃到 `<base>`。
   - 判据口径（别靠肉眼）：拿 CDP 看 `document.querySelector('img[src]')?.naturalWidth`，破图是 `0`。

## 九、最小骨架（可抄，已验证能装上）

四个文件，一个占座位的插件就活了。目录名随意，`package.json` 的 `name` 决定插件 id。

```
my-hello/
  package.json
  index.js          # host 半；只做 UI 可以不要，但要留着（预检会看 main 指向的文件在不在）
  lib/client.js     # client 半：真正上屏的那一份
```

`package.json`：

```json
{
  "name": "my-hello",
  "version": "0.1.0",
  "description": "最小示例：在设置页加一页",
  "main": "index.js",
  "dsh": { "client": { "entry": "./lib/client.js", "platform": "web" } }
}
```

`index.js`（host 半；没工具就让它空着，别删 —— `main` 指的文件必须存在）：

```js
module.exports = {
  name: 'my-hello',
  apply() {}
}
```

`lib/client.js`（client 半；一个 `settings.section` 页签）：

```js
window.__ModuleLoader__.load({
  id: 'my-hello',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const jsx = require('react/jsx-runtime')

    exports.inject = ['slots']   // 座位是服务之外的东西，必须在这里声明；不写则 apply 里的 ctx.slots 不存在
    exports.apply = (ctx) => {
      ctx.slots.register(
        { name: 'settings.section', label: '我的示例' },
        () => jsx.jsx('div', { className: 'p-8 text-sm' }, '装上了，座位生效了。')
      )
    }
    return module.exports
  }
})
```

装：设置 → 自定义扩展 → 安装目录 → 选 `my-hello` 目录（或让 agent 调 `ExtensionInstall({ path })`）。
装完去「插件市场 → 已安装」能看到它；设置页右侧菜单会多一项「我的示例」。

三条最容易踩的：

1. **`inject` 里必须写 `slots`** —— 否则 apply 跑起来也注册不了座位，日志只有一句
   `装上但没激活：[plugin:x] ctx 不暴露 "slots"`（自验时真踩到过）；
2. `id` 必须与 `package.json` 的 `name` 对得上（`@a/b` ≡ `a-b`），否则重载会判「没注册任何模块」；
3. 座位名必须真在我们表里（§六），写错当场抛 —— 这是故意的；
4. 资源路径只能写相对的（见 §八 第 8 条）。
