# T-274-B 工具面「声明 ready → 实际没接」：静态对账清出 3 条真缺口

| 项 | 值 |
|---|---|
| 状态 | **已修 + 量具有硬闸**（2026-11-11 19:0x） |
| 父需求 | T-274（dev 全面盘点） |
| 量具 | `node scripts/probes/tool-routing-parity.mjs` |
| 提交 | 见 changelog |

## 一、为什么要有这一条：dev 只测了 22/84

T-274 那份盘点实测 22 项，其余 58 项写「通路已由同类证明，边际收益低」跳过。

**未测 ≠ 通过。** 而逐个点按钮既慢又只覆盖点过的那几个 —— 更需要一条**能全扫**的判据。

## 二、判据（这才是主线该管的）

> 每个工具在 C# executor 里发一个**方法名** → 壳侧必须有一条路径接住它。

接不住会掉进 `reverse.rs` 兜底，回 `Tauri 壳尚未实现该反向请求：X`。
**每跑一次就是一次「声明 ready、实际炸」**，而 agent 拿到它只会以为工具本身坏了。

### 量化结果

```
== 工具面路由对账（C# 发出 32 个方法名）==
  有落点 32 / 落兜底 0
```

修之前：`有落点 29 / 落兜底 3`。

## 三、三条真缺口

| 方法 | C# 发起方 | 真相 |
|---|---|---|
| `ssh:exec` | `AgentRuntimeSshToolExecutor.cs:220` | sidecar `ssh-handlers.ts:121` **早就注册了** |
| `ssh:connection:list` | 同文件 `:220` | sidecar `ssh-handlers.ts:80` **早就注册了** |
| `extension:execute-js-tool` | `AgentRuntimeExtensionExecutor.cs` | **主仓自己也是 stub** |

前两条是**纯路由缺口**：`ssh.rs` 从 T-181 起就整域透传，但只挂在**正向** `bridge.rs::handle` 上，反向一条都没路由。

第三条照抄主仓 `stub-reverse-handler.ts:14-20` 的固定失败文案，理由见 §五。

## 四、修法

`reverse.rs` 加两条分支（在 `image:generate` 之后、兜底之前）：

```rust
// ssh：整份参数透传给 sidecar，冒号换斜杠。不剥 input——
// AgentRuntimeSshToolExecutor.cs:205-215 把 connectionId/command/timeoutMs/execId
// 全写在顶层，套一层反而全变 undefined。
if method.starts_with("ssh:") { … }

// extension:execute-js-tool：回业务失败，不落兜底
if method == "extension:execute-js-tool" { … }
```

## 五、为什么第三条要单独接，明明主仓也没实现

**两种失败的语义完全不同**：

| 回什么 | agent 的理解 |
|---|---|
| 落兜底「Tauri 壳尚未实现」 | 它以为**壳瘸了** ⇒ 换别的办法、反复重试、或向用户报「这个版本没有这功能」 |
| 「这个扩展没有 JS 运行时」 | 它知道**是扩展本身的事** |

照抄主仓文案，保持两仓对 agent 的说法一致。

## 六、量具的两个坑（都踩了，都修了）

### 坑 1：误抓三类非请求字面量

初版用「抠所有像 `a:b` 的字面量」，抓出 39 个，其中 7 个是假的：

| 误抓 | 实际是什么 |
|---|---|
| `goal:run-state` | `context.EmitEventAsync(...)` —— **发事件**，不回执 |
| `project:cowork` | 可见性上下文标签（`ToolVisibilityPolicy` 的 `ctxStr`） |
| `plugin:feishu:bitable:*` 等 5 条 | 业务通道名，最终走 `plugin:exec` 转给 sidecar |

改成只认 `AgentRuntimeReverseRequests.RequestAsync(context, "<方法>", …)` 这一种调用形态 ⇒ 39 → **32 个真实反向请求**。

### 坑 2：`present` —— 初版是**假判据**

初版分支表只写 `{ kind, value }`，判「方法名能不能匹配上表」。
**那是假的**：把 `if method.starts_with("ssh:")` 整行删掉，表里还有 `ssh:`，照样报「0 缺口」。

实测抓到的：

```
破坏前：有落点 32 / 落兜底 0    exit=0
破坏后：有落点 32 / 落兜底 0    exit=0   ← 删了代码还报绿
```

**一个删了代码还不报警的量具，比没有量具更坏** —— 它会让人相信已经修好了。

修法：每条分支必须先在源码里找到自己（`present: /if method\.starts_with\("ssh:"\)/`），
找不到就作废、算落兜底、并单独报一条「量具表与源码不符」，退出码 1。

修之后：

```
破坏后：有落点 30 / 落兜底 2    exit=1
        🔧 量具表与源码不符
          ssh:*  —— 期望匹配 /if method\.starts_with\("ssh:"\)/
        ❌ 落兜底
          ssh:connection:list
          ssh:exec
```

### 坑 3：自检正则误报 8 条

`^\s*if` 会连 `spawn_blocking` / `and_then` 闭包里的嵌套 `if let` 一起抓。
改成只扫分派函数体内（`// ── 渲染端这一路 ──` 到 `// ── 其余两路 ──` 之间）的 4 空格缩进 `if`。

## 七、仍未覆盖的

静态对账只能证明「有落点」，**不能证明「落点行为正确」**。
行为层还得靠运行时实测，这条量具只是把「一调就报壳未实现」这一整类筛干净。

`is_renderer_method` 那 17 条（`ask-user/request`、`browser/tool-request` 等）走渲染层，
量具只验了它们在白名单里，**没验渲染层真的注册了对应处理**。
