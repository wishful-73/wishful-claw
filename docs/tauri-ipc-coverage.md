# Tauri 壳 IPC 覆盖率终审（T-068）

> 2026-11-07 · 本仓 `wishful-work`
> 量具：`scripts/probes/ipc-gap-scan.mjs`（自检 `ipc-gap-verify.mjs`，8/8 通过）

## 0. 一句话结论

**权威分母 365，壳侧覆盖 153（41.9%），缺口 212 —— 其中 68 个渲染层真有调用方（该补），144 个零调用方（死通道）。**

另有一批**从未进过分母**的通道（`launcher:*` / `file-search:*` / `clipboard:*` 等 41 条），壳侧 36 条未处理，它们对应 4 个还没做的辅助窗口。

---

## 1. 先把口径钉死

之前这份文档给过好几组数字（179/403、160/368、160/403……），每轮都不一样。原因是**三个集合并成一个大分母在算**，而它们的语义根本不同：

| 集合 | 条数 | 语义 | 「有实现」意味着什么 |
|---|---:|---|---|
| `MESSAGEPACK_INVOKE_CHANNELS` | **357** | 渲染层 → 壳/worker，**要返回值** | 必须真有一个 handler |
| `HOOK_IPC_CHANNELS`（数组里展开） | **8** | 同上 | 同上 |
| `MESSAGEPACK_SEND_CHANNELS` | 7 | 渲染层 → 壳，fire-and-forget | 只要求收得到 |
| `MESSAGEPACK_EVENT_CHANNELS` | 55 | 壳 → 渲染层，**推送** | **不存在「实现」这个概念** |

**只有 INVOKE 该算覆盖率分母。** EVENT 那 55 条拿去问「有没有实现」是错的：它们是壳主动推的，渲染层只管收。

- **权威分母 = 357 + 8 = 365**
- 三集合合计 419，去重 415（INVOKE∩EVENT 1 条、SEND∩EVENT 3 条）

> **`channels.ts` 的 338 不是分母。** 它是一张常量表，漏了一批通道。

---

## 2. 本轮修好的四个「让结论失真」的缺陷

这些都是**量具自己坏了**，不是壳的问题。不修的话每轮报出来的数字都不能用。

### ① 数组边界用 `indexOf('])')` → 会静默截断

```js
// 旧
const body = src.slice(src.indexOf('MESSAGEPACK_INVOKE_CHANNELS'), src.indexOf('])', bodyStart))
```

数组中间的注释里只要出现 `])`，就会提前截断，**不报错**，分母悄悄变小。现在改成**括号配平**（跳过字符串与注释）。同时也纠正了 `HOOK_IPC_CHANNELS` 的取法 —— 整文件扫会把 `HOOK_REVERSE_METHODS` 的 `hooks/run` 也收进来，虚增一条。

### ② 扫描靠整文件单引号配对 → 一次错位全盘报废

`clipboard/main.tsx` 里 `'clipboard:hide'` **明明白白写着**，旧正则却扫不到：JSX 里的英文撇号 / 注释里的单引号让 `'([^']+)'` 在整文件范围错位，66 个字面量只认出 2 个。

现在改用 `['"]([通道形状])['"]`，**不跨行、不跨引号**，配对不可能错位。

### ③ 常量表被当成「路由表」跳过 → 走常量的通道全被算成零调用方

渲染层大量写成 `ipcClient.invoke(IPC.FS_READ_FILE_BINARY, ...)`，通道名只出现在 `channels.ts`。旧版把 `channels.ts` 归进「路由表，跳过」，于是这些通道全部被报成「零调用方」。

现在把 `channels.ts` 解析成 `CONST -> 'channel'` 映射，再扫 `IPC.CONST` 的引用点。**这一条修完，`live` 从 0 涨到 68。**

### ④ 分母外通道单独成段 → 真实缺口看不见

`window.api.invoke(ch)` 走 `toMessagePackChannel()`，对**任何** channel 都直接拼 `:msgpack`，不查表。所以不在 365 里的通道照样会被调进来。

实测 41 条分母外通道有真实调用方，`file-search:query` 就在里面 —— 而它正是 T-072 要做的那个窗口。

### ⑤ 泛型参数带 `[]` 的 invoke 直接蒸发

```ts
window.api.invoke<LogFileInfo[]>('log:list-files', {})   // 旧正则匹配不到
```

旧正则 `\.invoke\s*(?:<[^>()]*>)?` 在 `LogFileInfo[]` 的 `[` `]` 上失配，于是 `log:list-files` / `log:read-file` / `log:cleanup` **三条真实通道既不进分母、也不进「分母外」段，从报告里彻底消失**。

而壳侧 `bridge.rs:499-514` 明明已经实现了它们 —— 也就是说：**这是量具漏报，不是壳缺实现**。如果只看报告，会以为日志页好好的；如果有人照着「缺口清单」去补，就是白干一遍。

现在不再用正则啃泛型：先定位 `.invoke(` 或 `.invoke<`，**从第一个 `(` 之后取引号串**，中间泛型内容有多长、带多少 `<>[]` 都不影响。

---

## 3. 现状数字

```
权威分母            365   (357 字面量 + 8 HOOK 展开)
壳侧已覆盖          153   41.9%
缺口                212
  ├─ 有真实调用方    68   ← 该补
  └─ 零调用方       144   ← 死通道，补了也没人用
分母外但被调用       41   其中壳侧未处理 36
```

算术自洽：`153 + 212 = 365`，`68 + 144 = 212`。

---

## 4. 该补的 68 个（按调用点数量）

| 通道 | 调用点 | 归属 |
|---|---:|---|
| `ssh:fs:read-file-binary` | 7 | SSH 文件（预览器读图/音频/docx 全靠它） |
| `plugin:exec` | 6 | 插件执行 |
| `ssh:fs:list-dir` | 5 | SSH 目录树 |
| `ssh:fs:read-file` | 4 | SSH 读文件 |
| `ssh:fs:stat-path` / `ssh:fs:write-file` | 3 / 3 | SSH |
| `process:kill` / `ssh:connection:list` / `terminal:input` / `terminal:resize` | 2 each | 进程 / SSH / 终端 |
| `browser:*`（3）、`commands:load`、`extension:*`（4）、`mcp:*`（4） | 1 each | 各自成族 |
| `plugin-asset:*`（6）、`plugin:*`（10）、`ssh:*`（14）、`terminal:*`（3） | 1 each | 各自成族 |

**按族看，SSH 一家占了 30 条**，是最集中的缺口。这是主仓 `ssh:*`（40 条）没迁完的直接后果。

---

## 5. 零调用方的 144 个 —— 别再花时间

`plugin:*` 29、`ssh:*` 10、`hooks:*` 8、`sync:*` 7、`team-runtime:*` 7、`mcp:*` 6、`souls:*` 6，其余零散。

这些**渲染层没有任何引用**。要么是主仓也有但本仓没做的功能，要么是纯死通道。

> **`hooks:*` 8 条要注意**：它们定义在 `src/shared/hooks/types.ts` 的 `HOOK_IPC_CHANNELS` 里，并通过 `...Object.values(HOOK_IPC_CHANNELS)` 进了分母，但**全仓没有任何地方引用这个常量**。也就是说这 8 条是「登记了但没人用」—— 删掉常量更诚实，留着只是让分母虚高。

---

## 6. 分母外的 41 条 —— 多数是多窗口的功能

| 族 | 条数 | 对应窗口 | 壳侧状态 |
|---|---:|---|---|
| `launcher:*` | 17 | 快速启动器 | **全缺** |
| `clipboard:*` | 8 | 剪贴板历史 | **全缺** |
| `file-search:*` | 5 | 文件搜索独立窗（含 `:init`/`:status` 推送） | **全缺** |
| `log:*` | 3 | 日志面板 | ✅ **已实现** |
| `main-window:*` / `app:*login-item*` | 4 | 设置面板 | 部分缺 |
| 其他 | 4 | | |

壳侧 36 条未处理。

> **`log:*` 是已实现却被旧量具漏报的例子**（§2 缺陷⑤）。`bridge.rs:499-514` 三个 handler 都在，泛型正则把它们扫没了。别照着旧报告去补 —— 那是白干。

`launcher` / `clipboard` / `file-search` 需要新建窗口 → 归 T-072。

---

## 7. 工具用法

```powershell
# 覆盖缺口全表
node scripts/probes/ipc-gap-scan.mjs

# 反向验证（拿 6 个已知答案 + 2 条算术断言自检）
node scripts/probes/ipc-gap-verify.mjs
```

**改完量具必须跑 verify。** 这个脚本前三版全是「看起来对」但结论假的 —— 分母少一截、调用方扫不到、常量表被跳过。判据坏掉的量具比没有量具更糟：它会让人去补一个不存在的缺口，或者漏掉一个真实缺口。

---

## 8. 与 T-072 的关系

T-072（多窗口面全缺）的 `file-search` 部分，通道全部落在**分母外**。这意味着：修 T-072 不会让 41.9% 这个数字变化 —— 那 41 条根本不在统计范围里。

**口径建议**：以后报覆盖率时同时给两个数：
- **主窗口链路**（365 分母）：153/365 = 41.9%
- **多窗口链路**（41 分母外）：5/41 = 12.2%（`log:*` 3 条已实现，计入）

合成一个数没有意义，因为它们的宿主是两类东西（`bridge.rs` 的分发 vs 独立窗口）。
