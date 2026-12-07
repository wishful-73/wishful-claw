# t3-iter-19：图片预览看得全（T-592）+ 启动桥降噪（T-599）+ 终端面板默认隐藏（T-587）+ 折叠块标题间隔（T-604）

- 状态：**🔧 进行中**（2026-12-07 16:1x 开）
- 分支：`dev/t3-iter-19`（从 `main` @ `a6da930` / v2.0.16 拆出）
- Plan: [`docs/plans/t3-iter-19/plan.md`](../plans/t3-iter-19/plan.md)
- 变更日志：[`docs/plans/t3-iter-19/changelog.md`](../plans/t3-iter-19/changelog.md)
- 需求编号：T-592 / T-599 / T-587 / T-604（T-593 中途撤回）
- 迭代定位：**四条功能，互相零交集**。开轮只有 T-592；16:48 T-593 撤单；16:53 从公共池补进 T-599 / T-587；17:47 补进 T-604。

## 为什么是这两条（→ 为何只剩一条）

公共池 6 条按 `docs/requirements/README.md` §三 分堆：bug 堆只有 T-592 一条，全收；
新需求里挑 T-593（渠道消息渲染进聊天窗），理由是它最省力 —— 渠道事件与回执刚在 t3-iter-18
（T-600 / T-603）打通，链路是热的。其余 4 条（T-575 欠现场、T-587 改默认行为、T-597 跨三层、
T-599 属优化）留池。

**16:48 T-593 撤回**：老大说上个迭代在飞书上没复现，出问题的是微信。代码回退（`e0ef0ff`），
单回 `docs/requirements/T-593.md`，§9.1 写下了下次开工要先做微信 / 飞书差分。

**16:53 补进 T-599 / T-587**：老大「查看下公共池，再选两条进来」。选的是池里**最独立的两块**：
T-599 只改首屏一段退避，T-587 只改终端面板默认行为；T-597（跨三层）留池当单独一轮，
T-575 欠现场、T-593 刚退，都不动。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-592](../plans/t3-iter-19/requirements/T-592.md) | 图片预览不能缩放/旋转，大图被裁 | ✅ 已实施，待老大看观感 |
| [T-599](../plans/t3-iter-19/requirements/T-599.md) | 启动桥 404 密度 ~40 条 | ✅ 已实施（~40 → 7 次），待老大看 404 条数 |
| [T-587](../plans/t3-iter-19/requirements/T-587.md) | 终端面板默认隐藏 + `terminal/show` | ✅ 已实施，待老大看「跑命令不弹面板 / 说想看能出来」 |
| [T-604](../plans/t3-iter-19/requirements/T-604.md) | 折叠块标题下方 15px 间隔 | ✅ 已实施，待老大看「内容滚到标题下 15px 就消失」 |
| T-593 | 渠道来的用户消息没渲染进聊天窗 | ❌ **16:48 撤单** —— 代码 `e0ef0ff` 回退，单在 [公共池](../requirements/T-593.md) |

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

## 门禁（本轮最新实测，2026-12-07 17:5x）

| 项 | 结果 |
|---|---|
| `typecheck` | 0 错 |
| `ci:checks` | **137/137**（累计新增 `image-viewer-fit` / `startup-bridge-backoff` / `terminal-panel-hidden` / `collapsible-header-gap`） |
| `npm test`（含 C#） | **184/184**（17:4x） |
| `check-file-size` | 超行 75 / 豁免 61 / 待拆分 14 / **无标记 0** |
| `test:image-viewer-fit` | 14 断言 |
| `test:image-lightbox` | 15 断言（第 3 组按新口径改写：不再要求 `object-contain` 静态回退） |
| `test:terminal-panel-hidden` | 19 断言 |
| `test:collapsible-header-gap` | 15 断言 |

## T-604：15px 没长在内容上，也没按原话的 `padding-top`

老大说的「内容区域一个 padding-top 15px」，直觉是对的（要的就是 15px 留白），
但那个位置在我们的布局里做不到：极简档执行中唯一的滚动容器是 `CappedMessageShell`
（`maxHeight: 60vh`），它既是**滚动内容**（padding 会跟着一起滚走）又**永远贴底**
（内容顶部那份 padding 从没进过可视区）。所以 15px 挂在 **sticky 标题的 `after`** 上 ——
静止时是留白，滚动时正好在那里挡住内容。视觉结果一样，只是生长位置不同。

新闸 `tests/collapsible-header-gap` 同时钉反向：**滚动容器不许出现 `pt-[..px]` / `paddingTop`**，
以及 T-579 的封顶与贴底不许被顺手改掉。

## 原则巡检（本轮开工）

按 `docs/principle-drift.md` §三 逐条扫，**新增 0 条**：

- 新增的三个文件都没有「系统内建工具当依赖」的问题（纯 TS/React，无 spawn）。
- 新增文件里没有 `DateTimeOffset.UtcNow` 之类的日志时间戳；`console.error` 沿用既有 `[ImageViewer]` 前缀。
- 图片读取仍走 `IPC.FS_READ_FILE_BINARY` 原通路，没有新增直接 `fs` 调用（跨进程边界未被绕过）。
- `max-h-none max-w-none` 只出现在被 `fitScale` 缩放的画布内 —— 缩到框内是这个组件的前提，不是样式兜底。

## 交接

- **待老大验的四条**：T-592（大图完整 / 缩放跟手）、T-599（404 条数）、T-587（跑命令不弹面板、说想看能出来）、
  T-604（内容滚到标题下 15px 就消失、T-598 的底色/圆角不被破坏）。
- **T-593 撤单那一刀是个教训**：读码能证明「某条路有缺陷」，不能证明「那就是用户看到的那一次」。
  它被当成 bug 提上来是因为旧读码结论，而飞书验不出来就说明方向错了。下次遇到「只在某渠道出现」，
  先做渠道差分再下刀。
- 本轮代码只动了图片预览三个新文件 + `ImageViewer` / `ImageLightbox` / `image-lightbox` 断言，
  没碰渠道收发、没碰 agent 自动回复链路。
