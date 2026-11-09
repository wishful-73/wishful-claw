# Plan: T-174 剪贴板增强

> 所属迭代：`w3-iter-3`（[plan.md](../../plan.md)）
> 需求单：[T-174.md](../requirements/T-174.md)
> 阶段：**阶段五 验收通过（2026-11-09）**（阶段一探索 / 阶段二规划 / 阶段三规划验证见本文 §四）

## 一、目标

让 `Ctrl+Shift+V` 真的能唤起一个剪贴板历史面板：复制过的东西都在、能点回填、能删除、能固定、
重启后还在。补齐 `clipboard:*` 十条通道 + 弹出窗口 + 全局快捷键。

## 二、阶段一探索结论（只读侦察）

### 2.1 渲染层契约（这是硬约束，壳侧照它写）

`src/renderer/src/clipboard/main.tsx` 是完整实现，**一行都不用改**。它要的东西：

| 通道 | 入参 | 返回 |
|---|---|---|
| `clipboard:get-history` | `null` | `ClipboardEntry[]` |
| `clipboard:get-config` | `null` | `ClipboardConfig` |
| `clipboard:update-config` | `Partial<ClipboardConfig>` | `ClipboardConfig`（更新后的完整配置） |
| `clipboard:copy` | `{ id }` | **`boolean`** |
| `clipboard:delete` | `id`（**裸字符串，不是对象**） | `ClipboardEntry[]`（删除后的列表） |
| `clipboard:toggle-pin` | `id`（**裸字符串**） | `ClipboardEntry[]` |
| `clipboard:clear` | `null` | `ClipboardEntry[]`（空数组） |
| `clipboard:hide` | `null` | 无 | 
| `clipboard:read-image` | `{ file }` | `{ dataUrl? }` ✅ **已实现** |
| `clipboard:write-image` | `{ data }` | `{}` / `{ error }` ✅ **已实现** |

推送（壳 → 渲染层，不是 invoke）：
- `clipboard:history-updated` → `ClipboardEntry[]`
- `clipboard:theme-refresh` → 任意

### 2.2 两个容易写错的地方

1. **`delete` / `toggle-pin` 传的是裸字符串**（`main.tsx:174` `invoke('clipboard:delete', id)`），
   不是 `{ id }`。而 `copy` **是** `{ id }`。同一个面板两种形状，照抄别"统一"。
2. **`copy` 返回 `boolean`**，`main.tsx:149` 拿它判断成败。

### 2.3 数据结构

```ts
interface ClipboardEntry {
  id: string
  text: string
  type?: 'text' | 'image'      // 缺省视为 'text'（老条目没这个字段）
  imageFile?: string            // clipboard-images 目录下的文件名
  imageWidth?: number
  imageHeight?: number
  timestamp: number
  preview: string               // 列表里显示的摘要
  lastUsed?: number
  pinned?: boolean
}

interface ClipboardConfig {
  enabled: boolean
  maxDays: number      // 默认 7
  maxItems: number     // 默认 100
  accelerators: string[]   // 默认 ['Ctrl+Shift+V']
  hideOnBlur: boolean      // 默认 true
}
```

### 2.4 现有代码资产

| 资产 | 状态 |
|---|---|
| `src/tauri/src/clipboard.rs`（245 行） | 有 `read_image` / `write_image`，`handle()` 只认 2 条 |
| `bridge.rs:494` | 已挂 `crate::clipboard::handle(...)`，早于兜底 ✅ |
| `arboard = "3"` | **已在 `Cargo.toml`** ✅ |
| `src/renderer/clipboard.html` + `main.tsx` | 完整 ✅ |
| `vite.renderer.config.mts:56` | 已配 `clipboard` 多页入口 ✅ |
| Rust 窗口创建 | ❌ 无 |
| 全局快捷键插件 | ❌ 无 |

## 三、步骤清单

- [x] **步骤 1**：`Cargo.toml` 加 `tauri-plugin-global-shortcut`，`lib.rs` 注册插件
      → 验证：`cargo build` 通过
- [x] **步骤 2**：新建 `src/tauri/src/clipboard_history.rs` —— 数据结构 + JSON 读写 + 淘汰逻辑（纯函数，可单测）
      → 验证：`cargo test` 新增用例通过（去重 / maxItems / maxDays / pinned 不被挤）
- [x] **步骤 3**：`clipboard.rs` 接上 8 条通道（get/update-config、get-history、copy、delete、
      toggle-pin、clear、hide）→ 验证：`cargo test` + `cargo build`
- [x] **步骤 4**：轮询线程（文本 250ms / 图片 1000ms）+ 去重，写入 `Arc<Mutex<..>>`
      → 验证：`cargo test` 里用注入的假读取器测捕获逻辑；实机复制文本能进内存
- [x] **步骤 5**：落盘（dirty 标记 + 30s 定时 + 隐藏/退出时刷）+ 启动加载
      → 验证：重启壳后历史还在
- [x] **步骤 6**：建 `clipboard` 弹出窗口（420×560、无边框、skipTaskbar、alwaysOnTop、show:false）
      → 验证：dev 壳能通过 IPC 唤起，渲染层正常加载
- [x] **步骤 7**：全局快捷键 `Ctrl+Shift+V` + 被占用时的失败回报
      → 验证：按快捷键弹出/隐藏
- [x] **步骤 8**：失焦隐藏 + 每次显示前推 `clipboard:history-updated` / `clipboard:theme-refresh`
      → 验证：点别处自动消失，再按快捷键内容是最新的

## 四、涉及文件

| 文件 | 动作 |
|---|---|
| `src/tauri/Cargo.toml` | 改（加 `tauri-plugin-global-shortcut`） |
| `src/tauri/src/lib.rs` | 改（注册插件） |
| `src/tauri/src/clipboard.rs` | 改（245 → 约 400 行，接 8 条通道） |
| `src/tauri/src/clipboard_history.rs` | **新建**（历史模型 + 落盘 + 淘汰，纯逻辑） |
| `src/tauri/src/clipboard_window.rs` | **新建**（窗口创建 + 显示/隐藏 + 失焦） |
| `src/tauri/src/main.rs` 或 `lib.rs` | 改（启动轮询线程、注册快捷键） |

## 五、参考源码

- 主仓 `D:\claw\wishful-claw\src\main\clipboard-enhancer.ts`（656 行）—— 语义照抄，实现重写
- 本仓 `src/renderer/src/clipboard/main.tsx` —— 契约来源，不改

## 六、阶段三规划验证（自检）

| 检查项 | 结论 |
|---|---|
| 步骤是否覆盖目标 | 8 步覆盖 10 条通道 + 窗口 + 快捷键 + 落盘 ✅ |
| 每步有无验证点 | 每步都有，纯逻辑走单测，窗口/快捷键走实机 ✅ |
| 路径符合项目结构 | `src/tauri/src/*.rs` 平铺，与 `clipboard.rs` / `mcp.rs` / `skills.rs` 同构 ✅ |
| 分层依赖 | 无新增跨层依赖，壳侧自足 ✅ |
| 参考源码正确 | 主仓 656 行是唯一权威 ✅ |

**❌ 项：0**
