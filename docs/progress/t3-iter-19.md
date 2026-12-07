# t3-iter-19：图片预览看得全（T-592）+ 渠道来的用户消息进聊天窗（T-593）

- 状态：**🔧 进行中**（2026-12-07 16:1x 开）
- 分支：`dev/t3-iter-19`（从 `main` @ `a6da930` / v2.0.16 拆出）
- Plan: [`docs/plans/t3-iter-19/plan.md`](../plans/t3-iter-19/plan.md)
- 变更日志：[`docs/plans/t3-iter-19/changelog.md`](../plans/t3-iter-19/changelog.md)
- 需求编号：T-592 / T-593
- 迭代定位：**两条，一 bug 一需求**。上个迭代收口了渠道链路，这一轮把「图片预览」和「渠道来的话要看得见」补上。

## 为什么是这两条

公共池 6 条按 `docs/requirements/README.md` §三 分堆：bug 堆只有 T-592 一条，全收；
新需求里挑 T-593（渠道消息渲染进聊天窗），理由是它最省力 —— 渠道事件与回执刚在 t3-iter-18
（T-600 / T-603）打通，链路是热的。其余 4 条（T-575 欠现场、T-587 改默认行为、T-597 跨三层、
T-599 属优化）留池。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-592](../plans/t3-iter-19/requirements/T-592.md) | 图片预览不能缩放/旋转，大图被裁 | ✅ 已实施，待老大看观感 |
| [T-593](../plans/t3-iter-19/requirements/T-593.md) | 渠道来的用户消息没渲染进聊天窗 | 🔍 待验收（会话忙时只入队不落会话） |

## T-592：根因是两个「各写一份」

表面是「有些图能缩有些不能」，实际是两条渲染路径各自维护了一套状态：

1. **有盘上路径** → `ImageViewer`，`<img>` 是 `max-w-none`（原图裸像素），容器 `overflow-hidden`，
   初始 `scale = 1`。4000px 的截图就是 4000px 铺在 900px 的框里，多出来的直接被切 —— 用户说的
   「裁剪遮挡」。
2. **没有盘上路径**（`data:` / `blob:` / `http:`）→ `ImageLightbox` 的静态 `motion.img object-contain`，
   连缩放状态都没有，所以「不能放大缩小、不能旋转」。

修法是 §六 定下的「抽公共」，落了三个文件：

| 文件 | 角色 |
|---|---|
| `lib/preview/image-fit.ts` | 纯函数 `fitScale(image, box, rotation)` —— `min(1, …)`（小图不放大）、90°/270° 交换宽高、尺寸为 0 退回 1 |
| `lib/preview/use-image-transform.ts` | 缩放 0.25~5 / 旋转 / 平移 / 复位；`manual` 标记让用户手调过的视图不被容器 resize 顶掉；换图全归零 |
| `lib/preview/image-surface.tsx` | 两条路径共用的画布；量到容器尺寸前 `visibility:hidden`，否则首帧会以原图尺寸闪一下再缩回 |

`ImageViewer` 与 `ImageLightbox` 现在都只从 `useImageTransform` 取状态，各自不再握 `scale`。
`tests/image-viewer-fit` 把这条接缝钉死了 —— **两处必须共用，不许自带 `scale` state**，
因为「各写一份」正是这个 bug 的成因，不是巧合。

## T-593：取证把三个候选钉成一个

单据 §二 当时列了三种「看不见」的形态。关键证据在 `sendMessage` 的忙分支：
`if (state.streamingMessages[sessionId])` 里**只把消息塞进内存队列就 `return true`**，
根本不调 `beginUserTurn`。渠道会话正忙时，那条提问从未进过会话、也没落过库 ——
手机那头看到的「发了没反应」，是因为聊天窗里压根没有过它。

修法就是把「先落会话」提到入队之前，并给出队加一个「已记录」标记：

| 层 | 改动 |
|---|---|
| `session-slice` | 新增 `recordUserMessageForQueuedTurn`：只推进消息 + 裁窗口，不碰 streaming |
| `chat-store` | 忙分支先落会话 + 落库再入队；`recordedUserMessageId` 让出队时不再插第二条 user 气泡 |
| `use-chat-actions` | 队列项带 `transcriptMessageId`，派发按它分流到 `runQueuedMessageWithRecordedTurn` |

没有在渲染层加任何东西 —— 渠道路径与本地手打共用一个 `sendMessage`，气泡形态天然一致。

## 门禁（T-593 完成时实测）

| 项 | 结果 |
|---|---|
| `typecheck` | 0 错 |
| `ci:checks` | **135/135**（新增 `test:image-viewer-fit` / `test:pending-message-recorded` 两项） |
| `check-file-size` | 超行 75 / 豁免 61 / 待拆分 14 / **无标记 0** |
| `test:image-viewer-fit` | 14 断言 |
| `test:image-lightbox` | 15 断言（第 3 组按新口径改写：不再要求 `object-contain` 静态回退） |
| `test:pending-message-recorded` | 14 断言 |

## 原则巡检（本轮开工）

按 `docs/principle-drift.md` §三 逐条扫，**新增 0 条**：

- 新增的三个文件都没有「系统内建工具当依赖」的问题（纯 TS/React，无 spawn）。
- 新增文件里没有 `DateTimeOffset.UtcNow` 之类的日志时间戳；`console.error` 沿用既有 `[ImageViewer]` 前缀。
- 图片读取仍走 `IPC.FS_READ_FILE_BINARY` 原通路，没有新增直接 `fs` 调用（跨进程边界未被绕过）。
- `max-h-none max-w-none` 只出现在被 `fitScale` 缩放的画布内 —— 缩到框内是这个组件的前提，不是样式兜底。

## 交接

- 两条单据都需要老大真机过一眼：
  - T-592：点开大图是否完整可见、缩放是否跟手、浮层左下缩放条会不会挡图。
  - T-593：**在 agent 正在跑的当口**从手机发一条 —— 那正是本单修的那个分支。
- 本轮没有碰图片下载/复制、渠道插件收发、agent 自动回复链路（单据 §七/§八 的「不做什么」）。
