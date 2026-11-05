# Tauri 壳内存实测报告（T-017 / T-020 / T-021）

> 2026-11-04 实测。全部数据来自真实启动的 dev 壳，不是估算。
> 结论与预期的「内存泄漏」**不一致**，先看 §0。
>
> **后续补充**：§5.2 更正了一处被证伪的归因（读数偏小不是权限问题，是采样时机），
> §5.3 修掉了为没人看的数据白烧 CPU 的采样循环，§5.4 证伪了「生产构建能省内存」。
> §5.7 修掉「release 壳一直在连 devUrl」并首次拿到**真主界面**曲线，
> §5.8 清掉误嵌进 exe 的 sourcemap（19.40 → 10.51 MB）。
> 若只关心结论，看 §0 的表 + 下面这张「已证伪清单」。

### 已证伪的五条（别再重复猜）

| 曾经的猜测 | 实测结论 | 详见 |
|---|---|---|
| 壳读数偏小是 `sysinfo` 权限不足 | 不是。是采样时机太早（窗口后 56 ms） | §5.2 |
| 换 `GetProcessMemoryInfo` 能修读数 | 换完一模一样。白写一遍 FFI | §5.2 |
| dev 模式所以内存高，生产会好 | dev 176.5 vs prod 176.2 MB，差 0.3 MB | §5.4 |
| 那 176 MB 就是主界面内存 | **不是**。壳停在 SplashPage，测的是启动页 | §5.7 |
| `setup` chunk 3.72 MB 是首屏开销 | **不是**。Monaco 懒加载，首屏 0 次请求 | §5.7 |
| worker 252 MB 是 Server GC 开 20 个堆 | **不是**。默认 Workstation GC（空闲 13.9 MB / 10 线程） | §5.10.1 |
| 设 `DOTNET_gcServer=0` 能降 worker 内存 | 纹丝不动（250.8 vs 252.0）。本来就没开 | §5.10.1 |

这几条加起来说明一件事：**内存大头在应用层，不在壳，也不在构建方式。**
壳侧能做的（读数准、不白烧 CPU、真走内嵌资产）已经做完；再往下要动的是渲染层。

> **§5.10 追加**：worker 才是最大的单项（Electron 侧托管堆 **1060 MB**，是 Tauri 侧 5 倍），
> 而且与 GC 模式无关 —— 是**数据**占的。同时发现 Tauri 壳一直跑的是 **Debug 托管 worker**
> （`resolve_worker_path()` 找不到 AOT 产物就回退），不是 AOT。

## 0. 结论先行

**没有发现持续泄漏。之前记录的高内存是两回事：启动峰值 + 惰性 GC。**

| 现象 | 是不是问题 | 依据 |
|---|---|---|
| 启动后 renderer 235 MB | ❌ 不是 | 是 WebView2 加载完整 React 应用的一次性开销 |
| 静置 110 秒后总量下降 651 → 583 MB | ❌ 不是 | 空闲时浏览器自己回收了 |
| 3000 次 IPC 后 renderer +84 MB | ❌ **不是泄漏** | 强制 GC 后回落到 **198 MB**，比基线 232 MB 还低 |
| Rust 壳进程 +0.3 MB / 3000 次 | ✅ 健康 | 壳侧没有按次数累积 |

**最关键的一条实测**：

```
基线               renderer 232.1 MB   heap 62/78
3000 次 IPC 后      renderer 328.8 MB   heap 82/128
强制 GC 后          renderer 198.0 MB   heap 61/63     ← 比基线还低
```

如果真泄漏，GC 之后回不去。**回得去，就不是泄漏。**

> ⚠️ 但「不是泄漏」≠「没问题」。见 §4：真正的风险是**峰值**和**惰性 GC 导致的 RSS 虚高**，
> 在低内存机器上会被误判成泄漏，也会触发 Windows 的内存压缩（实测
> `Memory Compression` 常驻 760 MB）。

## 1. 测试方法（可复现）

### 1.1 干净地起一个壳

```powershell
$exe = '.\.wishful-claw\build-check\debug\wishful-claw-shell.exe'
$dataDir = '.\.wishful-claw\notes\mem-test'
Remove-Item $dataDir -Recurse -Force -ErrorAction SilentlyContinue
$env:WISHFUL_CLAW_SHELL_DEV        = '1'
$env:WISHFULCLAW_DATA_DIR          = $dataDir          # 隔离数据目录，绝不碰 .wishful-claw
$env:WISHFUL_CLAW_DEV_URL          = 'http://127.0.0.1:5173'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9235'
Start-Process $exe
```

### 1.2 只算「我起的那个壳」

⚠️ **这步最容易搞错。** 直接 `Get-Process msedgewebview2` 会把 Electron 生产版、
微信、Edge 浏览器、其他 WebView2 应用全算进来 —— 我第一次就是这么得到「2653 MB」这个假数字的。

必须**从壳的 PID 沿进程树往下找**：

```powershell
function Get-ShellTree($rootPid) {
  $all  = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $tree = @($rootPid); $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) {
      if ($tree -contains $p.ParentProcessId -and -not ($tree -contains $p.ProcessId)) {
        $tree += $p.ProcessId; $changed = $true
      }
    }
  }
  $tree
}
```

角色的判定**只能看命令行里的 `--type=`**，不能看进程名 —— WebView2 的
browser / renderer / gpu-process / utility 全叫 `msedgewebview2.exe`。

```powershell
if ($cmdline -match '--type=([a-z-]+)') { $matches[1] } else { 'browser' }
```

### 1.3 分离「活对象」与「未回收垃圾」

这是判定的分水岭。用 CDP 强制 GC：

```powershell
# 走 WebSocket 发这一条
{ "id": 1, "method": "HeapProfiler.collectGarbage", "params": {} }
```

同时读 JS 堆：

```js
performance.memory.usedJSHeapSize   // 活对象
performance.memory.totalJSHeapSize  // 含已分配未回收
```

**判定规则**：

| 强制 GC 后 | 说明 |
|---|---|
| 工作集回落接近基线 | 普通垃圾，不是泄漏 |
| 工作集停在高位不动 | **真泄漏**，要继续查分配栈 |
| JS 堆回落但工作集不回落 | 非 JS 侧持有（DOM / 原生 / 解码缓存） |

### 1.4 压测载荷

```js
// 3000 次连续 IPC，串行 await（并发会把内存曲线搞乱，看不出单次成本）
for (let i = 0; i < 3000; i++) {
  await window.api.invoke('fs:read-file', { path: 'D:\\claw\\wishful-work\\package.json' })
}
```

## 2. 实测数据

### 2.1 冷启动进程树（9 个进程，643 MB）

```
PID    Name                   Type              MB
20512  msedgewebview2         renderer         227.6   ← 最大头
35660  msedgewebview2         browser          138.3
17548  msedgewebview2         gpu-process       94.4
34844  wishful-claw-shell     —                 54.9   ← Rust 壳
29404  WishfulClaw.Worker    —                 50.9   ← .NET worker
23384  msedgewebview2         utility           37.9
34168  msedgewebview2         utility           19.4
29180  conhost              —                   10.3
12220  msedgewebview2         crashpad-handler    9.6
                                       合计 643.3 MB
```

分布特征：**WebView2 系 527 MB（82%），Rust 壳只占 55 MB（8.5%）。**

这印证了 `memory.rs` 头注释里的判断：*「72% 的内存在 webview2 上，恰恰是壳最看不见的那部分」*。
壳能持续优化的只有自己那 55 MB，动不了 WebView2 的大头。

### 2.2 静置曲线（每 30s，4 次）

| 时刻 | 总量 | renderer | browser | gpu |
|---|---:|---:|---:|---:|
| T+20s | 651.8 MB | 235.4 | 138.3 | 94.4 |
| T+50s | 593.1 MB | 190.6 | 137.0 | 84.5 |
| T+80s | 593.3 MB | 184.8 | 140.7 | 84.7 |
| T+110s | 582.9 MB | 175.1 | 140.3 | 84.8 |

**单调下降。** 启动后 20 秒内那 60~70 MB 是 React 首屏、字体、图标、IPC 握手的一次性开销，
闲置时浏览器会自己还回来。这解释了「刚打开觉得占内存很大」的观感。

### 2.3 3000 次 IPC 的逐进程增量

```
PID 16300  renderer      235.6 → 319.4   (Δ +83.8 MB)   ← 唯一涨的
PID 31252  browser       139.1 → 140.1   (Δ  +1.0 MB)
PID 30040  gpu-process    94.5 →  94.6   (Δ  +0.1 MB)
PID 35148  Rust 壳        55.5 →  55.8   (Δ  +0.3 MB)   ← 健康
PID 19248  .NET worker    51.3 →  50.6   (Δ  -0.7 MB)   ← 甚至降了
```

**结论：壳和 worker 都不按调用次数累积。** 增量全在 renderer，且如 §2.4 所示可回收。

### 2.4 强制 GC 的判决（同一进程，同一次测试）

```
基线          renderer 232.1 MB   heap 62/78
3000 次后     renderer 328.8 MB   heap 82/128
强制 GC 后    renderer 198.0 MB   heap 61/63
```

平均每次调用产生 **约 28 KB 短命垃圾**，由 V8 的惰性 GC 攒着。
`totalJSHeapSize` 从 78 涨到 128 是**扩容**（V8 主动要更多页），不是占用 ——
GC 之后总容量回落到 63 MB，说明那 128 只是「暂时不想还」。

## 3. 根因分析：28 KB/次从哪来

`bridge_invoke` 每次要走完这条链：

```
渲染层 window.api.invoke(channel, payload)
  → shim dehydrate()      递归遍历 payload，重建对象         ①
  → Tauri JSON IPC        序列化成 JSON 字符串              ②
  → Rust bridge_invoke    解析 JSON → 转 MessagePack → worker
  → 回程 mp_to_json()     转回 JSON
  → Tauri JSON IPC        序列化成 JSON 字符串              ②
  → shim revive()         递归遍历 result，重建对象         ①
  → 渲染层拿到值
```

两处明确的浪费：

### 3.1 `dehydrate` / `revive` 无条件深拷贝

```js
function revive(value) {
  if (Array.isArray(value)) return value.map(revive)        // 新建整个数组
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) out[key] = revive(value[key])  // 新建整个对象
    return out
  }
  return value
}
```

**即使 payload 里一个 `Uint8Array` 都没有，也要把整棵对象树复制一遍。**
而 `fs:read-file` 这类调用传的是 `{path: '...'}`，返回值是一个纯字符串 ——
完全没有二进制，却照样走两次全树重建。

这是 28 KB/次的主要来源，也是最容易修的一处。

### 3.2 `toBase64` 是 O(n²)

```js
let bin = ''
for (let i = 0; i < bytes.length; i += CHUNK) {
  bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))  // 每次 += 复制整个累积串
}
```

字符串拼接在 V8 里是有 rope 优化的，但 `btoa(bin)` 之前会强制 flatten 一次整串。
只在真有二进制时才走到，所以不是本轮的 28 KB 来源，但是未来大 payload 的隐患
（`image:persist-chat`、`plugin-audio:append` 都走这条路）。

## 4. 真正的风险（不是泄漏，但值得治）

### 4.1 惰性 GC 让 RSS 虚高，会被误判成泄漏

`renderer` 在压测后停在 328 MB，实际活对象只有 82 MB。
用户或开发者看任务管理器，会以为软件在泄漏 —— **我自己一开始也这么判了**。

**处理方式**：Memory 诊断面板必须同时给出两个数：

| 指标 | 从哪来 | 意义 |
|---|---|---|
| `workingSetBytes` | `sysinfo`（壳侧采样） | 操作系统视角，含未回收垃圾 |
| `usedJSHeapSize` | `performance.memory`（渲染侧） | 活对象，真实占用 |

只看前者会把 GC 延迟当泄漏；只看后者会漏掉 DOM / 原生侧的真实增长。
**两个数放在一起，比值持续扩大才是泄漏信号。**

### 4.2 `--js-flags` 没有显式配置

目前完全用 WebView2 默认值。可调但**不建议乱调**：
`--js-flags="--max-old-space-size=..."` 调小会让大响应更容易 OOM，
调大则让 GC 更懒、RSS 更高。**没有实测依据前不动。**

### 4.3 Memory Compression 被拖起来

实测机器上 `Memory Compression` 常驻 760.9 MB。这不是壳的进程，
但壳的高峰值会推高整体内存压力、进而让 Windows 启用压缩 ——
**低内存机器上体感会变慢**。降低峰值（而不是降平均）才有收益。

## 5. 已实施与验证（T-017）

### 5.1 已做：`dehydrate`/`revive` 加「无二进制快速路径」

原实现无条件深拷贝整棵对象树，哪怕 payload 只是 `{path: '...'}`。
现在先用 `containsBinary` / `containsMpBin` 做一次**只读扫描**，没有二进制就原样返回：

```js
function revive(value) {
  if (!containsMpBin(value, 0)) return value   // 零分配
  return reviveDeep(value)
}
```

同时把 `toBase64` 的 `bin += ...`（O(n²)）改成数组收集 + 一次 `join`。

**实测效果（同一套 3000 次载荷）**：

| 指标 | 优化前 | 优化后 |
|---|---:|---:|
| 3000 次后 heap | 82 MB | **72 MB** |
| 3000 次后 renderer | 328.8 MB | 318.4 MB |
| 强制 GC 后 heap | 61 MB | 61 MB |

> **老实说：收益只有约 12%，不显著。**
> 原因是 `fs:read-file` 的载荷和返回值都很小（一次几十字节），
> 深拷贝的开销本来就小，快速路径省下的那点分配占比不高。
>
> 但**这个改动在别处有真实价值**：`db/*` 那类返回大数组的 channel
> （会话列表、消息历史）才是深拷贝的大户。这里没测那类载荷 ——
> **在有实测数据之前，不宣称它解决了什么。**

**回归验证**（这个才是重点，改坏了比不改更糟）：

| 用例 | 结果 |
|---|---|
| `Uint8Array` 载荷经 `{__mpBin}` 到 Rust 再返回 | ✅ `worker/ping` 正常 |
| 真实 MessagePack 往返（`ipcRenderer.invoke('fs:read-file:msgpack', bytes)`） | ✅ 回 `Uint8Array`，`byteLen=1` 正确 |
| 普通 channel（`fs:read-file`，26892 字节） | ✅ 长度正确 |
| `node --check shim/api-shim.js` | ✅ 语法通过 |

### 5.2 读数校准：一次被证伪的归因（T-020）

**症状**：壳读渲染进程 50 MB，PowerShell 读同一个 PID 190 MB，差近 4 倍。

**当时的（错误）归因**：`sysinfo` 用 `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ`
开句柄，权限不够导致 `WorkingSetSize` 偏小。照这个结论写了自声明的
`GetProcessMemoryInfo` 去换权限 —— **换完还是 50 MB**，说明根本没换到点子上。

**真因**：采样时机。日志时间戳摆在那儿：

```
11:07:29.346  主窗口已创建
11:07:29.402  memory role=renderer ... ws=50.5MB   ← 只隔 56 ms
```

窗口 `build()` 返回 ≠ 页面加载完。此刻 renderer 还在解析 React bundle，
工作集本来就是 50 MB 量级；20 秒后才爬到 190 MB。**拿加载中的瞬时值去比稳态值，
怎么比都差三倍**，跟权限一点关系没有。

**验证方法**（`TEMP-DUAL-PROBE`，同轮采样同时读 FFI 与 `sysinfo`，验完已删）：

| 进程 | PowerShell | FFI | sysinfo |
|---|---:|---:|---:|
| renderer | 191.2 MB | 192.3 MB | 192.3 MB |
| browser | 139.4 MB | 139.7 MB | 139.7 MB |
| gpu | 94.2 MB | 114.8 MB | 114.8 MB |
| shell | 55.8 MB | 55.7 MB | 55.6 MB |

三个来源同量级，`sysinfo` 与 FFI **逐进程一致**。权限假设正式作废。

**修复**：`memory.rs` 加 `FIRST_SAMPLE_DELAY = 8s`，首轮采样等页面稳定后再跑。
修复后壳读数 636.8 MB vs PowerShell 611.5 MB，逐进程吻合（差值来自两次采样的
时刻差与 GPU 进程波动）。

顺带修掉的两个真 bug：

| bug | 影响 |
|---|---|
| worker 在进程表里出现两次（`role=other` + `role=worker`） | total 已按 pid 去重，但日志里同一 pid 打两行、分类还不一致；改为从 `processes` 摘除 |
| `peakWorkingSetBytes` 恒为 0 | 面板显示假数据；改为真读 `PeakWorkingSetSize`（注意它**是进程出生至今的最高水位，不是本轮采样的高水位**，不能拿来画曲线） |

> **教训**：读数不对时先看**采样时刻**，再怀疑 API。时间戳是免费的证据，
> 而「换个 API 重写一遍」是最贵的验证方式 —— 这次就白写了一遍 FFI。

### 5.3 采样节流：为没人看的数据每分钟烧 0.78% CPU（T-021）

**发现方式**：T-020 把读数校准后，顺手查了 `diagnostics:memory` 的渲染层调用方 ——
**一个都没有**。

```
src\main\ipc\diagnostics-handlers.ts          注册了 handler（Electron 侧）
src\tauri\src\bridge.rs                       实现了对应分支
src\tauri\shim\api-shim.js                    注释里提到它
src\renderer\...                              零调用
```

也就是说采样循环是个**没有消费者的造数机**，却按 5 秒节奏跑全树枚举 + 一次 worker IPC。

**实测代价**（60 秒窗口，`TotalProcessorTime` 差值）：

| | CPU 时间 | 折算 |
|---|---:|---:|
| 修复前 | 0.469 s / 60 s | **0.78% 单核常驻** |
| 修复后 | 0.000 s / 60 s | 测量精度以内 |

单次 `capture` 约 39 ms（`System::refresh_processes_specifics(All)` + 逐进程
`OpenProcess`/`GetProcessMemoryInfo` + `worker/memory` 往返）。

**修法**：`Latest` 兼作节流阀。`json_or_capture()` 刷 `last_read_ms`；
采样循环每轮先问 `should_sample(panel_idle, since_log)`：

- 落盘到点（5 分钟）→ 必采，趋势数据不能断
- 面板最近 60 秒内读过 → 采
- 否则 → 跳过

`should_sample` 抽成纯函数是为了可测（`capture` 依赖真实进程树，单测里没法断言）。
新增 2 个测试，其中 `idle_shell_skips_sampling_but_still_logs` 第一版还写错了断言
（拿「5 秒前读过」当空闲，实际仍在 60 秒窗口内），被测试当场拦下 —— 这个用例本身
就是节流窗口的规格说明。

**为什么不等面板真做出来再修**：面板要做但还没做，而现在的代价是**每天 11 分钟 CPU
白烧**。节流只在「有人看」时才付这笔钱，两种状态都正确，不需要等。

### 5.4 dev vs 生产：**不是 dev server 的锅**（T-022）

之前所有内存数据都是在 dev 下测的（`vite` dev server + HMR + sourcemap），
一直有个未验证的假设：*「上线生产构建能省一大截」*。

**实测否决了它。** 首次跑 `vite build` 出 `src/tauri/dist-renderer`，
再用 `cargo build --release` 起生产壳，两边都在 T+70s 静置后测：

| | renderer | 全树 |
|---|---:|---:|
| dev（vite 5173） | **176.5 MB** | 599.0 MB |
| 生产（`frontendDist`） | **176.2 MB** | 590.3 MB |

**差 0.3 MB，在噪声范围内。** dev server 只影响**加载速度**，不影响**稳态内存**。

这条很重要，因为它排除了最容易想到的优化方向。renderer 那 176 MB 是应用本身
（React 树 + 图标 + 编辑器 + mermaid/xterm/xlsx 等大依赖）的代价，要降只能改应用，
换构建方式没用。

**顺带发现的真问题**：首次生产构建打出两个巨型 chunk ——

```
assets/index-BPKgB50l.js    5,367.99 kB  (gzip 1,594.89 kB)
assets/setup-BzTZIAYh.js    3,719.54 kB  (gzip   962.91 kB)
```

单文件 5.3 MB，Vite 自己都警告了。这不直接影响稳态 RSS（浏览器按需解析），
但影响首屏冷启动时间与首屏峰值内存（§2.2 那条「启动 235 MB」的曲线）。

> **更正（后续实测）**：`setup-BzTZIAYh.js` 那 3.72 MB 是 **Monaco 编辑器**，且它在
> `mapDeps` 的动态导入列表里，首屏时间线 **0 次请求** —— 它是懒加载的，**不属于首屏开销**。
> 上面把它和 `index` 并列会误导。真正的首屏单文件只有 `index`。详见 §5.7。

`mermaid` / `xterm` / `xlsx` / `pdf-viewer` / `cytoscape` 这些大依赖是否都该在
`index` 的同步依赖图里，值得单独查一轮懒加载策略 —— 这是**应用层**的事，
不是壳的事，留作独立需求（已登记为 T-026）。

### 5.5 下一步（按性价比排序）

| 项 | 收益 | 风险 | 建议 |
|---|---|---|---|
| ① 诊断面板同屏显示 `usedJSHeapSize` vs `workingSet` | 消除「GC 延迟」误判为泄漏 | 无 | **先做** |
| ② 用 `db/*` 大数组载荷复测快速路径 | 才能判断优化是否值得 | 低 | 应该做 |
| ③ 关 `--disable-features=msWebOOUI` 之类无谓开关 | 未知 | 未知 | **不做**，没数据 |
| ④ 换 `--js-flags` 调 GC 阈值 | 未知 | 中 | **不做**，没数据 |
| ⑤ 生产构建 chunk 拆分 / 大依赖懒加载 | 降首屏峰值与冷启动 | 低 | 应用层，独立需求 |
| ~~⑥ 指望生产构建省内存~~ | ~~大~~ | — | **已证伪**，见 §5.4 |

> ②~④ 一律「先测再动」。§1.4 的压测脚本就是给后续验证用的，
> 改完必须用同一套载荷复测，否则数字不可比。

### 5.6 想调 WebView2 参数？先看这条（还没动手，先留证据）

CCF（Chromium Command Flags）能调内存，但 Wry 的实现有一个**覆盖语义**的坑：

`wry-0.57.1/src/webview2/mod.rs:308` 原文：

```rust
let additional_browser_args = pl_attrs.additional_browser_args.unwrap_or_else(|| {
  let default_args = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
  let mut arguments = String::from(default_args);
  if attributes.autoplay {
    arguments.push_str(" --autoplay-policy=no-user-gesture-required");
  }
  ...
});
```

**`unwrap_or_else`，不是「追加」。** 一旦调用 `additional_browser_args("...")`，
Wry 就会**丢掉**上面那三段默认值（禁 mini menu / 禁 PDF OOUI / 禁 SmartScreen，
以及 autoplay 策略）。想加一个参数就必须把这三段原样抄回去，否则会静默改变
一堆内建行为 —— 不报错，只是「怎么菜单变了 / 怎么自动播放不生效了」。

当前壳**没有**设置它，所以跑的是 Wry 默认值。实测 renderer 命令行确认：

```
--disable-features=msPdfOOUI,msSmartScreenProtection,msWebOOUI
--js-flags=--expose-gc          ← Tauri 默认已带，可走 CDP 调 gc()
--autoplay-policy=no-user-gesture-required
```

`--js-flags=--expose-gc` 是白送的能力：意味着**不做任何配置**就能通过 CDP
主动触发 GC，验证「是真泄漏还是惰性 GC」（§2.4 就是这么做的）。

**结论先挂在这里：暂时不动参数。** 理由和 §5.5 的 ③④ 一致 —— 没有数据支撑的
调参就是赌博，而且每次都要付上面那个「抄回默认值」的维护成本。

### 5.7 真实主界面内存首次拿到（T-024 / T-025）

§5.4 的 176 MB 是**假的** —— 那次壳停在 SplashPage，测的是启动页，不是主界面。
修掉 `custom-protocol`（T-024）之后才第一次进到真主界面。

#### T-024：release 壳从来没走过内嵌资产

| 环节 | 真相 |
|---|---|
| `tauri-2.12.5/src/lib.rs:318` | `pub const fn is_dev() -> bool { !cfg!(feature = "custom-protocol") }` |
| 本仓 `Cargo.toml` | **从未启用** `custom-protocol`，于是 `is_dev()` 恒为 `true` |
| 后果 | `manager/mod.rs` 走 `devUrl`；`app.rs:346` 的 `#[cfg(dev)]` 分支不把资产编进 exe |

也就是说：**release 二进制一直在连 `http://127.0.0.1:5173/`**。停掉 dev server 就白屏、
标题退化成 `127.0.0.1`。根因不在 Tauri，在本仓直接调 `cargo build`，
没有官方 `tauri build` 那条自动追加 `--features custom-protocol` 的路径。

修法两条，第二条是防复发的关键：

1. `src/tauri/Cargo.toml` 补 `[features] custom-protocol = ["tauri/custom-protocol"]`；
2. `main()` 开头加编译期闸门 —— 非 debug 且没开 feature 时 `compile_error!`。

```rust
#[cfg(all(not(debug_assertions), not(feature = "custom-protocol")))]
compile_error!("release 构建必须启用 custom-protocol，否则壳会去连 devUrl");
```

验证：

| 动作 | 结果 |
|---|---|
| `cargo build --release`（无 feature） | ✅ 按设计 `error[E0080]` 编译失败 |
| `cargo build --release --features custom-protocol` | ✅ 成功，exe **5.4 MB → 9.49 MB** |
| 启动日志 | `tauri::is_dev=false` |
| CDP 页面 URL | `http://tauri.localhost/`，标题 `Wishful Claw`，`hasSplash: false` |

多出来的 4 MB 就是内嵌的前端资产。**这是修复存活的证据，不是退化。**

#### T-025：真实主界面曲线（420 秒静置）

| 角色 | 首点 | 末点 |
|---|---:|---:|
| renderer | 232.7 MB | 228.2 MB |
| main（壳） | 47.7 MB | 47.6 MB |
| worker | 166.9 MB | 166.9 MB |
| gpu | 128.9 MB | ~124.8 MB |
| browser | 143.2 MB | ~134.9 MB |
| utility ×3 | 41.4 / 19.6 / 9.6 | 39.9 / 19.6 / — |
| **全树** | **800 MB** | **753 MB** |

继续静置后全树降到 **675.6 MB**（renderer 158.2 MB）。
**420 秒无泄漏**，趋势是往下走，不是往上爬。

#### 两套壳同机对照（这次可以对照了）

| | 全树 | 主窗口 renderer |
|---|---:|---:|
| Tauri 生产（静置） | **675.6 MB** | **158.2 MB** |
| Electron 生产（已跑 25 h） | ~1962 MB | 821 MB |

⚠️ 仍然不能直接得出「Tauri 省 1.3 GB」：Electron 那边跑了 25 小时且加载过浏览器站点，
Tauri 这边是刚起的干净实例。**要对照必须同一操作序列、同一时长。**

#### 顺带定性的两件事

- **JS 堆只占 renderer 的一小部分**：生产路径 GC 后 JS 堆 35.3 MB，而 renderer RSS 168 MB
  ⇒ **约 133 MB 在堆外**（V8 编译后代码、DOM/layout/style、共享内存）。想降就得减 DOM 和依赖，
  调 GC 参数没用。
- **`setup-BzTZIAYh.js`（3.55 MB Monaco）不是首屏开销**：它在 `mapDeps` 动态导入列表里，
  首屏时间线 **0 次请求**。§5.4 把它和 `index` 并列是错的，已更正。

### 5.8 exe 里的 sourcemap：一次自己给自己埋的雷（T-027）

`custom-protocol` 修好之后（§5.7）exe 是 9.49 MB。重编一次却变成 **19.40 MB**。
体积不会自己涨，查下来是**为了分析塞进去的东西忘了拿掉**。

#### 根因链

| 环节 | 事实 |
|---|---|
| 诊断时怎么建的前端 | 手工加 `--sourcemap` 跑 build，产出 `src/tauri/dist-renderer` = **67.8 MB** |
| 其中 `.map` 占多少 | **51.4 MB**（`index` 的 map 17.49 MB、`setup` 的 map 13.68 MB），真实 JS 只有 16.4 MB |
| Tauri 怎么嵌入 | 按 `frontendDist: "dist-renderer"` 整个目录嵌，**不筛后缀** |
| 为什么没炸成 67 MB | Tauri 用 **Brotli 压缩**嵌入（`tauri-codegen-2.7.4/src/embedded_assets.rs`）。sourcemap 是 JSON，压缩率极高，51.4 MB 压到约 10 MB |

所以 exe 里那多出来的 ~10 MB，**全是 sourcemap**，对运行时没有任何用处。

#### 更该记的一条：`dist-renderer` 没有任何脚本负责生成

`tauri.conf.json` 只声明了 `"frontendDist": "dist-renderer"`，但**全仓没有任何构建脚本产出这个目录**
（`electron-vite build` 默认吐到 `out/renderer`）。它一直是**手工 copy** 出来的。
手工步骤没有留痕，于是「带 sourcemap 的版本」就这么被嵌进去了，还连编了两次。

#### 修法与验证

```powershell
npx electron-vite build                    # 产出 out/renderer，28.56 MB，0 个 .map
Remove-Item src\tauri\dist-renderer -Recurse -Force
Copy-Item out\renderer src\tauri\dist-renderer -Recurse
cargo build --release --features custom-protocol
```

| | 带 sourcemap | 干净产物 |
|---|---:|---:|
| `dist-renderer` | 67.80 MB | **28.56 MB** |
| `.map` 文件数 | 236 | **0** |
| exe | 19.40 MB | **10.51 MB** |
| 嵌入资产核对 | `index-BPKgB50l.js` + `.js.map` 都在 | `index-CFZny3-Q.js` / `setup-DaNajHbk.js`，`.map` 为 0 |

启动验证：页面 URL `http://tauri.localhost/`，标题 `Wishful Claw`，`hasSplash: false`，
会话列表正常渲染。**体积砍半，功能没动。**

体积没有副作用，内存也没有：同一实例刚起 717.1 MB，静置 3 分钟后 719.4 MB
（renderer 171.1 → 169.3 MB）。**sourcemap 本来就不参与运行，去掉它不该、也确实没有改变 RSS。**

> **待办（T-026 的前置）**：应该把 `dist-renderer` 的生成收进 `scripts/`，
> 让 `dev:tauri` / 发布流程自动产出干净资产。现在这条链是靠人记着的，记漏就是这次的 10 MB。
> 另外 sourcemap 本身不该进生产包 —— 真要排查，用 CDP + 独立 `.map` 文件即可。

> **已修（T-028）**：`scripts/build-frontend-tauri.mjs` 落地，`tauri.conf.json` 的
> `beforeBuildCommand` 指向它，`npm run build:frontend:tauri` 可直接调。
> 现在「产物里不该有 map」是**构建期断言**，记漏就构建失败，不再靠人记。见 §5.9。

### 5.9 `dist-renderer` 归位：从「靠人记」到「构建期断言」（T-028）

T-027 的根因不是 sourcemap，是**没有任何东西负责生成 `dist-renderer`**：

| 环节 | 修复前 | 修复后 |
|---|---|---|
| 谁生成 `dist-renderer` | 人手工敲 `npx vite build ...` | `node scripts/build-frontend-tauri.mjs` |
| `tauri build` 时 | 不生成，用目录里的**旧**东西 | `beforeBuildCommand` 自动重建 |
| 带了 `--sourcemap` | 静默嵌进 exe，10 MB | 显式 `--sourcemap` 才允许，且打印警告 |
| 意外出现 `.map` | 无人察觉 | **构建失败**（exit 1） |

脚本三步：清旧产物 → vite build（默认无 map）→ 产物自检。

实测两条分支：

```
node scripts/build-frontend-tauri.mjs              123 个文件, 16.35 MB, 0 个 .map    exit 0
node scripts/build-frontend-tauri.mjs --sourcemap  236 个文件, 67.80 MB, 113 个 .map   exit 0（带警告）
```

配套的两条 `.gitignore` 修正（都是这轮实际踩到的）：

| 问题 | 原因 | 修法 |
|---|---|---|
| `src/tauri/dist-renderer/` 会被提交 | `dist/` **不匹配** `dist-renderer`（glob 认完整目录名） | 单列一条 `src/tauri/dist-renderer/` |
| 新脚本 `scripts/*.mjs` 被静默忽略 | `scripts/*` 全忽略，只白名单放了几个 | 加 `!scripts/build-frontend-tauri.mjs` |

> ⚠️ 注意 `16.35 MB` 与 §5.8 的 `28.56 MB` 不一致：后者是 `electron-vite build` 的
> 产物（含 launcher / clipboard / file-search 四个入口的完整依赖），前者是同一份
> `vite.renderer.config.mts` 的输出。**两个数字不可直接比**，看 `.map` 数量就够了。

### 5.10 worker 是真凶：Electron 侧托管堆 1060 MB（T-029）

跑到这一轮才把注意力从 renderer 挪到 worker，因为一个反常数字：**private (252 MB) > working set (161 MB)**。
正常进程 WS 应大于 private（WS 含共享页）。这个倒挂说明大量内存是「已提交但没被触碰/已被换出」。

#### 5.10.1 先证伪了 Server GC

第一反应是 NativeAOT + 20 逻辑核 ⇒ Server GC ⇒ 20 个托管堆。**这个假设是错的**，实测打脸：

```
worker 空闲直测（同一个 exe，只改环境变量，各起一次）
default (unset)   WS=41.0 MB  Private=13.9 MB  threads=10
DOTNET_gcServer=0 WS=41.1 MB  Private=14.1 MB  threads=10
DOTNET_gcServer=1 WS=43.3 MB  Private=22.8 MB  threads=30   ← 30 个线程才是 Server GC 的样子
```

`default` 与 `gcServer=0` 完全一致、线程数 10，**默认就是 Workstation GC**。
也解释了为什么给壳设 `DOTNET_gcServer=0` 后 worker 数字纹丝不动（250.8 vs 252.0）——本来就没开。

#### 5.10.2 真因是「数据」不是「模式」

worker 自己上报的数据（`SystemModule.Capture()`，`GC.GetTotalMemory(false)`）：

| 侧 | 进程 | managed | heap | 工作集 |
|---|---|---:|---:|---:|
| Tauri | Debug 托管版 | **212.7 MB** | 178.1 MB | 164.2 MB |
| Electron | AOT 版（今天新起） | ~120 MB private | — | 131.9 MB |
| Electron | AOT 版（**跑了 15 小时**） | **1060.8 → 1062.9 MB** | 1069.9 MB | — |

Tauri 侧两次独立启动 managed **都恰好是 212.7 MB**，说明是稳定态而非泄漏。
Electron 侧那个 1060 MB 是另一回事：**15 小时里从 926.7 涨到 1062.9**，且 `heap` 从
908.9 涨到 1073.9 —— 这是真的在长。

```
2026-11-04T10:34  managed=926.7MB   heap=908.9MB   frag=7.5MB
2026-11-04T12:24  managed=1060.7MB  heap=1047.1MB  frag=18.6MB
2026-11-04T15:54  managed=1058.6MB  heap=1073.9MB  frag=19.8MB
```

#### 5.10.3 两条独立的问题，别混为一谈

| | Tauri worker | Electron worker |
|---|---|---|
| 二进制 | **Debug 托管版**（0.12 MB） | **AOT 版**（18.12 MB） |
| managed | 212.7 MB（稳定） | 1060 MB（**缓慢增长**） |
| 性质 | 启动即到稳态，不涨 | 15 小时 +136 MB，**疑似泄漏** |
| 归谁 | 本仓可控 | 主仓 / 应用层 |

**关键副作用**：Tauri 壳的 `resolve_worker_path()` 只找
`src/runtime/WishfulClaw.Worker/bin/Debug/net11.0/`，`resources/worker/` 里没有 AOT 产物，
所以**壳的实测数据混了 Debug 构建的开销**。这一条让 T-025 的 worker 数字偏高，但
renderer 数字不受影响。

> **结论**：worker 的 1060 MB 是本轮发现的**最大单项**，比整个 renderer（158–240 MB）还大，
> 但它属于**主仓的应用层泄漏**，不在本仓「跑通壳」范围内。已登记为 T-030（需回主仓处理）。

#### 5.10.4 AOT 也救不了那 212 MB（一个重要反直觉结果）

既然壳跑的是 Debug 托管 worker，直觉是「换 AOT 会省内存」。**用现成安装版 AOT worker
做 A/B，结果一模一样**：

```
WISHFUL_CLAW_WORKER_PATH=<Debug 托管版>   worker WS=161.9 MB  private=253.2 MB  managed=212.7 MB
WISHFUL_CLAW_WORKER_PATH=<AOT 版>         worker WS=138.6 MB  private=249.5 MB  managed=212.7 MB
                                          ↑ 工作集降 23 MB          ↑ private 几乎没变，managed 一字不差
```

**`managed=212.7 MB` 在三次独立启动、两种构建方式下完全相同。**
`GC.GetTotalMemory(false)` 只有一个解释：**这 212 MB 是同一份数据被真正加载进托管堆**，
跟 JIT/AOT 无关。AOT 只省了 23 MB 工作集（原生映像不用 JIT 编译），救不了托管堆。

> 三次独立启动都是 212.7 MB（Debug×2、AOT×1），说明是**启动即定的稳态**，不是泄漏。
> 要降它得改**加载策略**（懒加载 / 分页 / 不预载全量索引），那是应用层的事。
> **不要再花时间在构建方式上** —— 这条路已经测到底了。

## 6. 踩过的坑（勿重复）
| 坑 | 真相 |
|---|---|
| `Get-Process msedgewebview2` 加起来 2.6 GB | 混进了 Electron 生产版、微信、Edge，**不是本壳** |
| 磁盘缓存当成内存 | `Partitions/wishfulclaw-browser` 408 MB 全是 **Cache / Code Cache 文件**，与 RSS 无关 |
| `%APPDATA%\WishfulClaw` | 805 MB 但**已废弃**（最后写入 2026-09-09）；现役是 `~/.wishful-claw/electron-user-data` |
| `totalJSHeapSize` 涨了 = 泄漏 | 是 V8 **扩容**，GC 后会还 |
| 启动即 235 MB renderer | 一次性加载开销，静置 2 分钟自己掉到 175 MB |
| `getProcessMemory()` 返回全 0 | shim 里的占位实现，**全仓零调用方**，属死 API，不用修 |
| 壳读数比 PS 少 3 倍，怀疑权限 | **是采样时机**：窗口后 56 ms 就采，renderer 还在加载。见 §5.2 |
| 以为换个 API 能修读数 | 换完读数一模一样 —— 先查时间戳，别急着重写 |
| 「dev 模式所以内存高，生产会好」 | **假的**：实测 dev 176.5 vs prod 176.2 MB，差 0.3 MB。见 §5.4 |
| `additional_browser_args` 是「加参数」 | **是覆盖**（`unwrap_or_else`）。设了就得手抄 Wry 的三段默认值，否则内建行为静默变化。见 §5.6 |
| release 壳「当然」是内嵌资产 | **不是**。`custom-protocol` feature 从没启用，一直在连 `127.0.0.1:5173`。见 §5.7 |
| 实测 176 MB 就是主界面 | 测的是 SplashPage。真主界面 renderer 158–232 MB，全树 675–800 MB。见 §5.7 |
| `setup` 3.72 MB 拖慢首屏 | 懒加载，首屏 0 次请求。别拿 chunk 大小当首屏开销，要看时间线 |
| `failed to remove file ... (os error 5)` 是 feature 配错了 | **不是**。是壳在跑、exe 被占用。先按 PID 精确停壳再编 |
| exe 从 9.49 涨到 19.4 MB 是「内嵌资产变多了」 | 一半是 sourcemap。诊断用 `--sourcemap` 构建的产物被一起嵌进去了，见 §5.8 |
| `dist/` 那条 gitignore 能挡住 `dist-renderer` | **不能**。glob 认完整目录名，`dist/` ≠ `dist-renderer`。得单列。见 §5.9 |
| 新加的 `scripts/xxx.mjs` 会被 git 跟踪 | **不会**。`scripts/*` 全忽略，只白名单放了几个，不明确放行就静默漏提交。见 §5.9 |
| worker 252 MB private > 161 MB WS，是 Server GC 开了 20 个堆 | **假的**。实测默认**不是** Server GC：空闲时 13.9 MB / 10 线程；强制 `gcServer=1` 才 22.8 MB / 30 线程。252 MB 是**真实数据**。见 §5.10 |
| 设 `DOTNET_gcServer=0` 能降 worker 内存 | 数字纹丝不动（250.8 vs 252）。因为默认本来就是 Workstation GC，没得降。见 §5.10 |
| Tauri 壳跑的是 AOT worker | **不是**。`resolve_worker_path()` 找不到 AOT 产物就回退到 `bin/Debug/net11.0`，那是 **CoreCLR 托管版**（`coreclr.dll` / `clrjit.dll` 都在）。见 §5.10 |
| 「内存大头在应用层」可以适用于 worker | **不适用于 Electron 的 worker**。它托管堆常年 1060 MB，是 Tauri worker（213 MB）的 **5 倍**。见 §5.10 |
| 换 AOT worker 能省那 212 MB | **不能**。AOT 只省 23 MB 工作集，`managed` 一字不差还是 212.7 MB —— 那是**数据**，不是 JIT 开销。见 §5.10.4 |
