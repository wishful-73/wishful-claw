# Tauri 壳内存实测报告（T-017 / T-020 / T-021）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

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

**2026-11-06 更新（T-089 收口）：确实存在一条真实的、按次计费的泄漏 —— 根因是 React 19 dev 构建的 performance timeline 无界累积，已修复并验证。见 §5.13。**

**2026-11-07 更新（T-116）：反复截图这条链路已实测治愈；「切会话 +37 MB」是误报，不是泄漏。见 §0.1。**

| 现象 | 是不是问题 | 依据 |
|---|---|---|
| **切换会话 Private +1.3 MB/次，200 次不衰减** | ✅ **真泄漏（已修）** | React 19 dev 的 `logComponentRender` 每次渲染写 `performance.measure` 且永不清理；50 万条累计 418 MB。修复后切 60 次仅 +1.4 MB，静置回落到基线以下。**§5.13** |
| **反复截图/读图冲到 2–4 GB** | ✅ **已治愈（T-116 实测）** | 40 次真实 `desktop:screenshot:capture` 往返：JS 堆**全程锁定 91.4 MB，净变化 −0.0 MB、峰值 +0.0**，DOM 节点恒 730。worker managed 从 4 → 16 MB 后稳定不动。**§0.1** |
| **切会话 heap +37 MB** | ❌ **误报** | 原 `stress-cycle.mjs` 循环内不 GC，把可回收垃圾当持有量。补 GC 后同一批切换 **Δ+0.4~0.6 MB**，nodes / JSEventListeners 全 Δ0。**判据已修正进脚本（§0.1）** |
| 启动后 renderer 235 MB | ❌ 不是 | 是 WebView2 加载完整 React 应用的一次性开销 |
| 静置 110 秒后总量下降 651 → 583 MB | ❌ 不是 | 空闲时浏览器自己回收了 |
| 3000 次 IPC 后 renderer +84 MB | ❌ **不是泄漏** | 强制 GC 后回落到 **198 MB**，比基线 232 MB 还低 |
| Rust 壳进程 +0.3 MB / 3000 次 | ✅ 健康 | 壳侧没有按次数累积 |

**最关键的一条实测（§5.13）**：

```
基线（499,667 条 measure）   Private 783.5 MB
clearMeasures() + GC        Private 365.4 MB   ← 一次释放 418.1 MB
清空后切 20 次               +0.471 MB/次（R²=0.23，噪声）
```

修好后再测：切 60 次 **+1.4 MB**，静置 60 秒回到 **−0.6 MB（低于基线）**。修复前同口径是切 20 次 +34.4 MB、静置只回落 8%。

> ⚠️ 「不是泄漏」的旧结论仅适用于 IPC/启动峰值那几项。见 §4，峰值与 RSS 虚高在低内存机器上仍会被误判。
> 判据始终是：**GC 后回得去就不是泄漏**；但前提是**先确认增长落在哪个账户**——§5.13 的成本几乎全在 V8 账户之外。

### 0.1 T-116：两条链路的终审（2026-11-07）

#### 截图链路：已治愈

```
截图往返压力探针：40 次，每 5 次采样（scripts/probes/stress-screenshot.mjs）
#0 基线      heap=91.4MB total=93.0MB nodes=730 renderer=250MB worker=67MB(managed 4)
#40        heap=91.4MB total=93.0MB nodes=730 renderer=272MB worker=81MB(managed 16)

结果：基线 91.4MB → 结束 91.4MB (净变化 -0.0MB，峰值 +0.0MB)
判定：强 GC 后回得去 ⇒ 不是泄漏
```

40 次真实截图，**JS 堆一次都没动**。worker 的 `managed` 从 4 MB 涨到 16 MB 后彻底稳定——这是第一次截图时装配解码器的一次性成本，不是按次累积。

这条是 T-041（renderer 截图反复分配）/ T-042 / T-045（worker 组包放大 5.13x → 2.59x）/ T-049（`request_debug` 全量 body 推 renderer）四条链式修复的合围结果。**原始症状「反复截图推 2-4 GB」不再复现。**

#### 切换会话：原来那个警报是误报

`stress-cycle.mjs` 曾报出 4 条会话跨圈 **+23~+30 MB WARN**。核实后是**探针自己的缺陷**：

| 探针 | 采样前 GC | 6 圈结果 |
|---|---|---|
| `stress-cycle.mjs`（旧） | ❌ 只在开头 GC 一次 | heap 91 → 128（+37），判 WARN |
| `session-gc-truth.mjs`（新） | ✅ 每步都 GC | GC 后 **Δ+0.4~0.6 MB**，nodes/listeners 全 Δ0 |

**根因**：切会话会产生大量可回收垃圾（旧消息 VDOM、被替换的数组副本），V8 不立刻回收。**没 GC 的读数涨落是垃圾量，不是持有量。** 兄弟的判据「GC 后回得去就不是泄漏」正是为这种情况定的。

**已修进脚本**（不是只在文档里说）：`stress-cycle.mjs` 现在每次采样取两个读数——`GC前`（看这轮产生多少垃圾）+ `GC后`（看真实持有），判定只认 GC 后，阈值 10 MB。修正后同一批切换 4 圈读数 Δ+1 / −1 / +1 / 0，全部 ok。

> **教训**：泄漏探针自己必须先过「GC 后回落」这一关，否则它报的每个 WARN 都要重新验一遍。探针的判据坏掉，比没有探针更糟——它会让人去修一个不存在的问题。

#### 剩下的真实项

`renderer Private 286.2 MB / WS 344 MB`、进程树 Private 661.5 MB。这些**不随切换或截图增长**（上面两轮已证），是 WebView2 加载完整 React 应用 + GPU 进程的驻留成本。GPU 进程单独占 209 MB private，属 WebView2 默认行为，非本仓可控。

## 1. 测试方法（可复现）

### 1.1 干净地起一个壳

```powershell
$exe = '.\.wishful-claw\build-check\debug\wishful-claw-shell.exe'
$dataDir = '.\scripts/probes/mem-test'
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

### 5.11 本轮复测：renderer 没有 JS 堆泄漏，RSS 高是 WebView2 进程结构（2026-11-05 18:3x）

在 dev 壳（PID 19860，`npm run dev:tauri` 启动，视口 1680×1072，已开一个插件窗）上做了一次「GC 前后对比」+ 进程树清点。脚本 `scripts/probes/cdp-mem.mjs`（Node 原生 WebSocket，走 `HeapProfiler.collectGarbage`）。

**GC 三轮，数字纹丝不动：**

| 轮 | GC 前 used | GC 后 used | 回收 | DOM 节点 | scrollTop |
|---|---|---|---|---|---|
| 1 | 75 MB | 74 MB | 1 MB | 1343 | 3000 |
| 2 | 74 MB | 74 MB | 0 | 1343 | 3000 |
| 3 | 74 MB | 74 MB | 0 | 1343 | 3000 |

**判据照旧：GC 后回得去就不是泄漏。** 这里更进一步 —— 强制回收几乎回收不出东西（0~1 MB），说明**连惰性垃圾都没有**，`usedJSHeapSize` 稳定在 74 MB。

**进程树（13 个进程，1012.9 MB）：**

| 角色 | 进程数 | 合计 WS | 说明 |
|---|---|---|---|
| 主窗口 renderer | 1 | 225 MB | usedJSHeap 只有 74 MB ⇒ **151 MB 是 V8 引擎 + 纹理 + 未计入 JS 堆的 DOM 内存** |
| 插件窗 renderer | 1 | 52 MB | 独立 `data_directory`，证明是独立渲染进程 |
| browser（×2） | 2 | 276 MB | 主窗一个、插件窗一个 |
| gpu-process（×2） | 2 | 195 MB | 同上，各一份 |
| utility（×4） | 4 | 114 MB | 网络 / 存储 / 音频等 |
| crashpad | 2 | 20 MB | |
| worker | 1 | 80 MB | `managed=22.5MB heap=30.6MB sessions=0 img=0.0MB` |

**这张表最重要的两条：**

1. **`sessions=0` / `img=0.0MB`** —— worker 侧没有残留会话缓存、没有图片字节。兄弟提到的「空闲会话后端仍占着」在这个场景下**没发生**（当前会话没触发过压缩重置）。
2. **开一个插件窗 = 多 6 个进程 + 约 400 MB**。上表对比 T-017 时代的 9 进程 643 MB，差的正是插件窗那一套（browser + gpu + utility ×2 + renderer + crashpad）。**多窗口的真实成本不是一个窗口，是一整套 WebView2 进程组** —— 这条决定了 T-072 多窗口面该怎么排期。

**为什么 225 MB ≠ 泄漏**：`usedJSHeapSize` 是 V8 的 JS 对象堆，`WorkingSet` 还包含渲染引擎自身的原生内存（布局树、样式、纹理、字体、command buffer）。**差值稳定不涨就不是泄漏** —— 但这条判据只在「同一页面、同一操作序列」下成立，不能拿它解释「反复截图涨到 2-4 GB」。

**关于「反复截图暴涨」在 Tauri 壳上复现不了**（查证结论，不是推测）：

`reverse.rs:228-239` 明确写着「其余两路（桌面控制 / 主进程 method）尚未实现」，走的是 `respond_error`。而截图工具的链路是 `DesktopScreenshot` → worker `InvokeMainAsync(context, "window:capture-self", …)` → 壳 `handle_reverse_request` → **这里直接回错误**。

⇒ **壳上截图功能压根跑不通**，所以「反复截图 → 4-5 份 base64 副本 → LOH 堆积」（T-032）这条路径**在 Tauri 侧无法复现**，只能在 Electron 侧测。补 T-037（`desktop:*`）之前，任何截图相关的内存数字都不适用于本仓。


### 5.12 T-089 切换会话的真泄漏：GPU 与 renderer 各一半，与渲染层只有两成关系（2026-11-05）

§5.11 的结论「renderer 没有 JS 堆泄漏」**依然成立**，但当时**漏看了一半的账**：所有采样脚本都只读 `role === 'renderer'` 的 Private，GPU 进程根本没进统计。

#### 5.12.1 先修采样口径（这是本轮最重要的方法修正）

`scripts/probes/attribute-process.mjs` 做全员归因，20 次切换、三轮采样取中位数：

| 角色 | pid | 起点 | 终点 | Δ | Δ/次 |
|---|---|---|---|---|---|
| **gpu** | 14080 | 110.4 | 143.0 | **+32.6** | **1.63** ⚠️ |
| **renderer** | 21532 | 875.4 | 906.1 | **+30.7** | **1.54** ⚠️ |
| worker | 27480 | 36.4 | 36.5 | +0.1 | 0.01 |
| shell | 2820 | 24.9 | 24.9 | 0.0 | 0.00 |
| webview2-host | 31988 | 52.4 | 52.4 | 0.0 | 0.00 |
| crashpad / NetworkService / StorageService | — | — | — | 0.0 | 0.00 |

**合计 +63.4 MB / 20 次 = 3.17 MB/次**，其中 **GPU 占 51%、renderer 占 49%**。

> 铁律补充：**判内存必须按进程角色全量归因，不能只看 renderer。** GPU 进程独立承载合成器纹理与瓦片，切会话时它和 renderer 一起涨。

#### 5.12.2 三组对照：只有「真的换会话」才涨

`scripts/probes/gpu-attribution.mjs`，同进程、同窗口、只改操作：

| 模式 | 操作 | GPU 斜率 | renderer 斜率 | 判定 |
|---|---|---|---|---|
| `idle` | 完全不操作 | **0.00** | 0.12 | 本底干净，时间漂移可忽略 |
| `same` | 反复点**当前**会话 | **0.00** | 0.61 | 有交互、有重绘，但**不换内容 ⇒ 不涨** |
| `switch` | 轮流点不同会话 | **1.63** | 1.54 | 真实切换 ⇒ 涨 |

⇒ **不是点击、不是重绘、不是时间**，是「换会话」这个动作本身。

#### 5.12.3 三层拆账：数据链路无罪、paint 占 18%、React 组件树重建占 82%

三组独立实验，载荷与渲染两个变量分开测：

| 实验 | 做法 | 载荷 | MB/次 | 结论 |
|---|---|---|---|---|
| **`big-payload-test`** | **只拉数据、完全不碰 DOM/store**，拉「消息最多的会话」 | **153 条 / 49.64 MB JSON** | **0.02** | **数据链路 100% 无罪** |
| `ipc-payload-test small` | 只拉 `db/sessions-list`（36 条） | ~KB | 0.23 | 无罪 |
| `bisect-render nodisplay` | 真实切换，消息区 `display:none` | 真实 | **0.99** | 剩 React 渲染 |
| `bisect-render baseline` | 真实切换，原样 | 真实 | **1.21** | 全量 |

**这一条是本轮最硬的判据**：49.64 MB 的 MessagePack 往返 10 次，`renderer` 纹丝不动（1022.7 → 1022.9），`backingStorage` 恒定 27.13 MB，`gpu` 恒定 110.4。

> ⇒ **壳的序列化 / base64 / MessagePack 解码链彻底排除。** 不用再查 `api-shim.js` 的 `toBase64` / `revive` / `dehydrate`。

拆账结果：

| 层 | MB/次 | 占比 |
|---|---|---|
| 数据链路（IPC + MessagePack + 反序列化） | 0.02 | 2% |
| paint / compositing（`nodisplay` 差值） | 0.22 | **18%** |
| **React 组件树重建（JS + Blink native wrapper）** | **0.99** | **82%** |

#### 5.12.4 一条反直觉的关键现象

**反复回到同一个会话（内容完全一致）仍然每次 +1.2~1.9 MB。** 同一份内容重复渲染也要分配 ⇒ 直接排除「按内容去重」的缓存（字形缓存、图片解码缓存、字体回退缓存）—— 那些第二次就该命中。

#### 5.12.5 与渲染量正相关，但虚拟化已经在工作

`correlate-size` 60 次、节点数 vs 单次增量：**r = 0.38~0.50**，弱到中等正相关。分组看更清楚：

| 会话节点数 | 典型 Δ |
|---|---|
| 1835（46 轮大会话） | 稳定 **+3 ~ +5.8** |
| 771 | +0.4 ~ +5.7 |
| 459（小会话） | **-2.5 ~ -1.5（多为负）** |

小会话会回落、大会话稳定涨 ⇒ **确实按渲染内容量计费**。

但 `nodisplay` 下 `nodes` 从 1835 掉到 372~385（消息区塌陷），泄漏仍有 0.99 ⇒ 说明成本发生在 **React 创建/销毁组件树的时刻**，而不是最终绘制。虚拟列表已经把滚动区压到视口量级（scrollHeight 5958 / client 690），所以「再虚拟化」已经没有空间。

#### 5.12.6 已排除清单（勿重复测）

| 假设 | 实验 | 结果 |
|---|---|---|
| V8 堆泄漏 | `HeapProfiler.collectGarbage` + `usedJSHeapSize` | 恒定 79~83 MB，GC 回收不出东西 |
| **ArrayBuffer / TypedArray 未释放** | `Runtime.getHeapUsage` 的 `backingStorageSize` | **恒定 27.13 MB，20 次切换纹丝不动** |
| **MessagePack / base64 / IPC 链路** | `big-payload-test` 拉 49.64 MB × 10 | **0.02 MB/次 ✅** |
| 纯 DOM 建删 | `repro-v2.mjs` 可见区容器反复建删 | ~0 |
| `ResizeObserver` 未销毁 | `observer-counter.mjs` 打补丁统计建/销 | 新建 +24，**存活仅 +1** |
| 事件监听累积 | 同上，add/remove 配对 | `document:pointerdown`、`pointermove` 各 **−192**（净减） |
| 定时器 / RAF | 同上 | timer −24、raf +169（RAF 是采样器自己的） |
| Image / Worker / WebSocket | 同上，Proxy 计数 | **全部 +0** |
| DOM 节点 / 监听器 / 文档数 | `Memory.getDOMCounters` | nodes 986 恒定、listeners 278 恒定、documents 1 恒定 |
| 与 CDP 调试通道有关 | `cdp-free-test.mjs` 注入定时器后**断开 CDP**，外部 PowerShell 采样 | 3 分钟 117 次 → +222.7 MB，**与 CDP 无关** |
| 会平台化 | `correlate-size` 60 次分三段 | 1.18 → 1.34 → **1.15**，**60 次后仍在涨，未收敛** |
| 时间漂移 | `gpu-attribution --mode idle` | GPU 0.00、renderer 0.12 MB/圈 ⇒ 本底可忽略 |
| 点击/重绘本身 | `gpu-attribution --mode same`（反复点**当前**会话） | GPU 0.00、renderer 0.61 ⇒ **不换内容就不涨** |
| `backdrop-filter` 合成层 | `isolate-css --mode noblur` | 2.75 → 2.15，只占两成 |
| 合成层 tiling | `bisect-render --mode notiles` | 1.10，只降 9% |
| **滚动水位线累积** | `watermark-test.mjs` 切 10 圈读容器 | scrollHeight **10701 → 10701（Δ0）**、容器内元素 1451 恒定、paddingBottom 恒定、spacer 恒定 ⇒ **水位线完全稳定** |
| **detached DOM 被持有** | `DOM.getDetachedDomNodes` | **16 次切换全程 = 1，Δ0** ⇒ 旧会话 DOM 子树确实被释放了 |
| **`db/messages-list-locator` 第二份全量** | `locator-test.mjs` 直调该通道 | 返回 **0 行** ⇒ 这条通道根本没跑通（另立 bug，见 §5.12.10） |
| Chromium 内部缓存不释放 | `Memory.prepareForLeakDetection` + `Memory.forciblyPurgeJavaScriptMemory` + 连续 5 次 GC | **只回收 10%（2.8 / 28.1 MB）** ⇒ 不是缓存 |

#### 5.12.7 当前定性（未修复）

**已收敛到的结论（每条都有实验支撑）：**

| 项 | 值 |
|---|---|
| 总量 | **3.17 MB/次切换**（renderer 1.54 + gpu 1.63） |
| 数据链路 | 0.02 MB/次 → **无罪** |
| paint / compositing | 0.22 MB/次 → **占 18%** |
| **React 组件树重建** | **0.99 MB/次 → 占 82%** |
| 收敛性 | 60 次后仍 1.22 MB/次，**不收敛** |
| JS 堆 / backing / DOM / listeners / detached | **全部恒定** |
| Chromium purge | 只回收 10% |

**最符合全部数据的假说（未验证，不当作结论）：Blink 分区分配器（arena）高水位保留。**

它能同时解释所有已观测现象：

- React 卸载旧消息树 → JS 对象被 GC（`usedJSHeapSize` 恒定）✅
- Blink 原生节点确实被释放（detached = 0）✅
- 活着的节点数不变（DOM counters 恒定）✅
- **但 LayoutObject / PaintLayer / 内联样式表所用的 arena 只把内存还给空闲链表，不还给 OS** ⇒ Private 单调涨 ✅
- 成本与内容量正相关（r=0.38~0.50）：每次重建的节点数越多，arena 越需要扩容 ✅
- 小会话（459 节点）时表现为负数：arena 有富余，从大会话切过去时释放多于分配 ✅
- purge / GC 都回收不掉：它不是缓存，是分配器保留 ✅

**与假说冲突的一点（必须记下，不能忽略）**：若只是「分配器涨到够用就停」，60 圈应该已经平台化，但实测仍在涨。所以**假说只解释了一部分**，剩余增长仍可能是真泄漏。

**下一步方向（按性价比）**：

1. **查 TanStack Virtual 的 measurement cache**（`useMessageListScroll.ts` 里的 `rowVirtualizer`）—— 每次切换是否复用同一个实例、是否累积 `measurementsCache`。
2. **查 `AssistantReplyRail` 的重测节流**（`railMeasureTimerRef` / `scheduledAssistantRailSyncRef`，见 `useMessageListScroll.ts:451-513`）—— 注释里明说在掐「写 scrollTop ⇒ 重测 ⇒ 重渲染 ⇒ 再布局」的自持环，说明这个环真实存在过。
3. **查 React 组件的 `key`**：若 key 含 `Date.now()` 或随机值，每次切换都会整树重建而不是 diff。
4. **考虑换判据**：与其继续找「谁没释放」，不如直接做「切换 200 次后 renderer 是否 OOM/变慢」的用户可感知验证。

#### 5.12.8 顺带发现的独立缺陷：`db/messages-list-locator` 恒返回 0 行

`locator-test.mjs` 对侧栏前 12 个会话逐个直调该通道，**全部返回 `rows=0`**。

链路已核实三层都「看起来对」：

- 前端 `binary-ipc.ts:22` `DB_MESSAGES_LIST_LOCATOR_MSGPACK_CHANNEL = 'db:messages:list-locator:msgpack'`
- 壳 `bridge.rs:91` `("db:messages:list-locator", "db/messages-list-locator", ParamShape::Wrap("sessionId"))`
- worker `DbModule.cs:47` `context.Register("db/messages-list-locator", DbMessageTools.ListLocator)`

但 `DbMessageToolsQueries.cs:71-74` 的 `catch` **把一切异常吞成空列表**：

```csharp
catch
{
    return WorkerResponse.Json(new List<MessageRow>(), ...);
}
```

⇒ 无论 SQL 失败、参数取不到、还是序列化炸掉，前端看到的都是「这个会话没有消息」。`useMessageListData.ts:285-327` 那边也只在 catch 里 `console.error`，界面上完全无感。

**后果**：右侧 `AssistantReplyRail`（对话轮次标记栏）拿不到数据。这是**功能缺陷，不是内存问题**，但它解释了为什么内存实验里这条通道「无罪」—— 它压根没返回数据。

必须单独立项修，且要先**去掉裸 `catch`**，让错误可见。

#### 5.12.9 方法教训（固化）

1. **判内存必须全进程角色归因**。本轮前半程所有脚本只读 `role === 'renderer'`，漏掉 GPU 那 51%，差点得出「只是 renderer 漏 1.5MB」的错误结论。
2. **对照组的载荷必须和真实场景同量级**。`ipc-payload-test --mode large` 第一次跑出 `msgs=16`（几十 KB），拿它证明「大载荷无罪」是无效对照；换成 153 条 / 49.64 MB 才有意义。
3. **`performance.memory` 不含 external**。必须用 CDP `Runtime.getHeapUsage` 的 `backingStorageSize` 才能排除 ArrayBuffer。
4. **CSS `display:none` 只跳过布局和绘制，不跳过 React 渲染**。它是「拆分渲染阶段」的正确工具，但**不能**用来证明「与渲染无关」。
5. **`catch { return 空 }` 会让功能缺陷伪装成「没数据」**。`ListLocator` 就是活例子。
6. **实验会污染基线**。本轮 renderer 一度被反复实验推到 1076 MB，之后所有斜率都不可信，只能按 PID 重启重来。

#### 5.12.10 修正：GPU 无罪，只有 renderer 在漏 —— §5.12.1 的「各占一半」是采样相位假象（2026-11-05 深夜）

上一节把 GPU 判成和 renderer 同等的泄漏源（1.63 vs 1.54 MB/次）。**这个结论错了。** 错因不是读数，是**算法**。

##### 错在哪

`attribute-process.mjs` 算斜率的方式是「末值减首值再除以次数」。切换会话的内存曲线**不是单调的，是周期锯齿**——周期恰好等于侧栏会话数。只要起止两点落在不同相位，相减就会造出一个漂亮的斜率。

`layer-count-test.mjs` 的逐轮原始数据把锯齿暴露得很清楚（20 次切换，4 个会话）：

```text
renderer: 244 256 263 265 277 285 286 295 293 317 315 252 262 276 282 293 298 317 312 263 271
gpu:      158 188 182 181 192 197 194 173 191 200 187 172 198 214 200 186 189 198 189 178 196
layers:    19  62  10  18  19  62  10  18  19  62  10  18  19  62  10  18  19  62  10  18  19
nodes:    957 3657 604 1268 957 ...                                      ... 957（每周期回到 957）
```

renderer 有一次 −63 MB 的回落（317→252），GPU 有一次 −42 MB（214→172）。**单调上升的曲线不会这样。**

##### 重做：60 次切换 + 三条独立判据

`scripts/probes/trend-test.mjs`（新建）。判据不是首末相减，而是：

1. **线性回归**看 R²（真泄漏 R² 高；锯齿 R² 接近 0）
2. **同相位分组**——按 `i % 会话数` 把样本分 4 组，组内首末对比（消掉锯齿）
3. **周期间峰谷漂移**——首周期 min/max vs 末周期 min/max（有上限缓存会重合，真泄漏会整体抬高）

| 进程 | 回归斜率 | **R²** | 同相位累计 | 折合每周期 | 周期均值走向 | 判定 |
|---|---|---|---|---|---|---|
| **renderer** | 1.263 MB/次 | **0.623** | +84.3 MB / 15 周期 | **5.62 MB** | 284→311→317→306→321→316→332→325→343→337→354→348→363→359→373 **单调抬升** | ⚠️ **真泄漏** |
| **gpu** | 0.276 MB/次 | **0.088** | +38.9 MB / 15 周期 | 2.60 MB | 165→200→198→199→195→204→200→200→204→200→200→204→197→204→206 **平的** | ✅ **非泄漏** |

renderer 的谷值从 269 抬到 344、峰值从 295 抬到 388，**整个窗口整体上移 75~93 MB**，这是硬证据。

GPU 那个「+2.60/周期」全部来自**第一个周期**（110.2 是冷启动未预热值，第二周期起就在 185~207 之间震荡）。它的 `R²=0.088` 说明数据里根本没有单调趋势，斜率是噪声。start 之后 gpu 就稳定在 ~200 MB。

> **固化：判内存斜率必须报 R²，并做同相位对照。** 只报「Δ/N」在周期性负载上会系统性造假。以后不允许再用首末相减的单一数字下泄漏结论。

##### worker 侧正式排除

`scripts/probes/worker-cache-test.mjs`（新建），切 20 次、每轮读 `worker/memory` 与 `worker/session-cache`：

| 指标 | 首 | 末 | 结论 |
|---|---|---|---|
| worker Private | 30.5 MB | **29.2 MB** | 负增长 |
| managedBytes | 9.0 MB | **2.9 MB** | 被 GC 回收（中途到过 11.5，回到 2.9） |
| LOH | 0.0 | 0.0 | 无 |
| `session-cache` 条数 | 0 | **0** | 从未驻留 |
| `session-cache` 字节 | 0.00 MB | **0.00 MB** | 从未驻留 |

T-091 之后观察到的「worker 0.47 MB/次」是**短样本噪声**，不是泄漏。`worker/session-cache` 恒为 0 说明 worker 侧压根没有会话级缓存驻留——兄弟担心的「空闲会话后端不释放」在 Tauri 壳 + 这个 worker 版本上**当前不成立**。

##### 原生分配器采样：拿到量级，拿不到符号

`native-heap-profile.mjs`（新建），CDP `Memory.startSampling` + `Memory.getSamplingProfile`，做 idle / switch 双窗口对照：

| 窗口 | 操作 | renderer | 采样总量 |
|---|---|---|---|
| A | 纯 idle 14 秒 | 348.2 → **348.2**（Δ0.0） | **0.00 MB** |
| B | 切 30 次 | 348.3 → 397.3（+49.0，1.63 MB/次） | **42.81 MB** |

**idle 窗口 0 分配**——泄漏 100% 由「切换」这个动作触发，与时间无关，与 §5.12.2 一致。

增量最大的分配点（ΔMB / 每次）：

| # | ΔMB | KB/次 | 最内层栈 |
|---|---|---|---|
| 1 | 8.53 | **291.2** | `0x7ff802d97fea ← 0x7ff8068c2cbc ← 0x7ff8044cb5dd …` |
| 2 | 8.48 | **289.6** | `0x7ff802d97fea ← 0x7ff8035e7f8c ← 0x7ff8044cae95 …` |
| 3 | 4.50 | 153.6 | `0x7ff802d97fea ← 0x7ff802d97c1b ← 0x7ff805c313af …` |
| 4 | 2.61 | 89.1 | 同 #3 父链 |
| 5 | 1.98 | 67.7 | 同 #3 父链 |

前两条合计 **581 KB/次，占总增量 40%**。

**限制（必须记下，不要再试）**：WebView2 是 release 构建，`GetSamplingProfile` 只回**裸地址**，没有符号名。想拿函数名需要 Chromium 符号服务器 + `--symbolize`，本机不具备。所以这条路线的产出上限就是「量级 + 相对占比」，**不要指望它直接指到源码行**。

但 291 KB 这个量级本身是信息：它不是 JS 小对象（那会是几十字节级），也不是 PartitionAlloc 的常规 bucket。**一块 300 KB 的连续分配**更像图片/位图缓冲（300×250 RGBA ≈ 300 KB）。

##### 当前结论（取代 §5.12.1 与 §5.12.7 的总量口径）

| 项 | 修正后 |
|---|---|
| 泄漏源 | **只有 renderer**，GPU / worker / shell / webview2-host 全部排除 |
| 斜率 | **1.26 MB/次**（R²=0.623），同相位 **5.62 MB/周期** |
| 触发条件 | 仅「切换会话」；idle 零分配 |
| 60 次外推 | +75.8 MB，**仍未收敛** |
| 最大单点分配 | 291 KB/次 + 290 KB/次（40%），量级指向位图缓冲 |

**下一步方向调整**：既然排除 GPU 与合成层，且分配量级指向位图，优先查**图片/图像相关路径**而不是 React 树：

1. `SessionSummaryPanel.tsx` / 消息渲染里是否每次切换都重新解码图片（`clipboard:read-image`、`image:*` 通道、`ImageBitmap`）。
2. `css image-set` / `background-image` 在切会话时是否重建解码缓存。
3. `AssistantReplyRail` 的重测（`useMessageListScroll.ts:451-513`）是否每次都建一个大 buffer。
4. 若仍无果，接受「分配器高水位 + 内容量正相关」这一定性，转做**用户可感知验证**（切 200 次后是否卡顿/OOM），而不是继续追无限小的斜率。

#### 5.12.11 工作集实验 + 一次自我纠错（2026-11-05 深夜）

`scripts/probes/live-vs-arena.mjs`（新建）：切 40 次把水位顶上去 → 对 renderer PID 调 `EmptyWorkingSet` → 空置 30 秒 → 再切 20 次。

| 阶段 | Private | Working Set |
|---|---|---|
| 起始 | 392.8 | 452.7 |
| 切 40 次后 | 449.4 | 511.5 |
| 清空工作集后立即 | **449.2** | **29.9** |
| 空置 +30 秒 | 447.0 | **30.7** |
| 再切 20 次 | **577.7** | 356.1 |

**结论行被我自己写错了，先纠正。**

脚本最后打印「WS 刷掉后自己爬回来了 ⇒ 真泄漏」，**这个推理不成立**。任何进程的页被重新触碰都会被重新调入物理内存，和有没有泄漏无关。拿它当泄漏判据等于把「你动了它」当成「它活着」。

真正有信息量的是这一对数字：

> **清空后 Private 449.2 MB 一动不动，WS 只剩 29.9 MB，空置 30 秒仍是 30.7 MB。**

即：**449 MB 的已提交内存里，只有约 30 MB 是常驻物理页**，其余是「已 commit、物理页被 OS trim 掉了」。

**这条证据的方向是反的 —— 它削弱「热活数据」假说，支持「分配器/虚拟提交高水位」。** 因为若是活对象被频繁访问，页会不断被 fault 回来，WS 不可能在 30 秒里稳定在 30 MB。

##### 但有一条比任何斜率都硬的证据：同一 PID 从未回落

`renderer` PID **5240** 贯穿了今晚全部实验（没重启过）：

| 时刻 | Private |
|---|---|
| T-091 修复后重测（几小时前） | 158.2 MB |
| `layer-count-test` 起始 | 244.3 MB |
| `trend-test` 起始 | 269.2 MB |
| `live-vs-arena` 起始 | 392.8 MB |
| `live-vs-arena` 结束 | **577.7 MB** |

**同一个进程、几小时内 +419 MB、从未回落。** 60 次切换的 `trend-test` 已证明它不平台化；这条时间线证明它跨实验持续累积。

⇒ **「分配器高水位会很快封顶」这个安慰性假说不成立。** 要么高水位上限极高（远大于当前工作集峰值），要么确实有真正的持有者。

##### 当前诚实定性

| 已确证 | 未确证 |
|---|---|
| 泄漏在 renderer，GPU/worker/shell 全排除 | 具体持有者是谁 |
| 1.26 MB/次（R²=0.623），同相位 5.62 MB/周期 | 是活对象还是分配器保留 |
| idle 零分配，只有切换触发 | 上限在哪（577 MB 时仍未封顶） |
| 同 PID 几小时 +419 MB 不回落 | 是否能被内存压力回收 |
| 449 MB 里仅 ~30 MB 常驻物理页 | — |

**方法教训（本轮第三次同类错误，必须固化）**：

1. **「指标回来了」不等于「泄漏」**。WS 回升只能说明页被重新触碰。判泄漏看的是「**不主动做任何事**时它退不退回」——本实验里空置 30 秒 WS 稳定在 30 MB、Private 稳定在 447，两个都没退，但 Private 也没涨，这才是干净的对照组。
2. **别拿会随操作变化的指标当结论**。WS、RSS、`totalJSHeapSize` 全属此类。
3. **同一 PID 的长时序列比任何短程斜率可信**。今后每轮实验开头必须记一次 `pid` 与 `Private`，收尾再记一次，形成跨实验时间线。

### 5.12.12 四路判别：V8 / DOM / Blink 全干净，978 MB 里的 810 MB 在记账之外（2026-11-05 深夜）

§5.12 留下的矛盾是「点击涨、只取数不涨」。这轮把它拆到底。

**采样对象**：壳 PID 22440（`target\debug\wishful-work.exe`），renderer PID 7916，CDP 9334，dev 库 `.wishful-claw-tauri-dev`。该 renderer 已被前面几轮压力测试推到过 1068 MB 峰值，**这一点后来被证明是本次实验最大的干扰项**。

#### ① V8 记账：只有 165 MB，而且不涨

`Runtime.getHeapUsage` 比 `performance.memory` 多给两个关键字段：`embedderHeapUsedSize` 与 `backingStorageSize`（后者是 ArrayBuffer 后备存储，在 JS 堆**之外**）。

| 指标 | 值 | 12 轮切换后增量 |
|---|---|---|
| `usedSize` | 51.7 → 52~88 摆动 | +16.5（摆动，不是趋势） |
| `backingStorageSize` | 27.1 | **+0.1** ← ArrayBuffer 无罪 |
| `embedderHeapUsedSize` | 85.5 → 88~106 摆动 | +5.8（摆动） |
| **RSS** | 953 → 1091.6 | **+137.8** |

结论：**V8 的四个账户加起来只有约 165 MB，而进程是 1000 MB**。也就是说 830 MB 根本不归 V8 管，「JS 堆泄漏」这个方向从一开始就找错了地方。

#### ② 强制 GC 无效（推翻 §4.1 的「惰性 GC」解释）

4 次 `HeapProfiler.collectGarbage`，每次间隔 900 ms：

```
GC 前 993.4 → 1000.2 → 996 → 1000 → 1000.1
```

GC 后 `used=53 embedder=88 backing=27`。**GC 之后回不去，就不是惰性 GC。** §4.1 那条判据（「GC 后回得去就不是泄漏」）这次的反面成立：回不去，说明有东西真被保住。但保住的不是 JS 对象。

#### ③ DOM：零漂移（同一相位对比）

关键在**同相位**：4 个会话循环，只有比较「第 1 轮的 k0」和「第 5 轮的 k0」才有意义。跨相位比（k0 对 k3）会被节点数的天然差异（604 vs 3097）骗掉 2500 个节点。

| 轮 | 目标 | nodes | listeners | RSS |
|---|---|---|---|---|
| 1 | k0 | 957 | 281 | 1007.5 |
| 2 | k1 | 3130 | 341 | 1002.5 |
| 3 | k2 | 604 | 246 | 1005.8 |
| 4 | k3 | 1094 | 276 | 1001.0 |
| 5 | k0 | **957** | **281** | 1008.9 |
| 6 | k1 | **3130** | **341** | 1014.9 |
| 7 | k2 | **604** | **246** | 1010.5 |
| 8 | k3 | **1094** | **276** | 1012.9 |
| 9 | k0 | **957** | **281** | 1013.5 |
| 10 | k1 | **3130** | **341** | 1011.5 |
| 11 | k2 | **604** | **246** | 1015.9 |
| 12 | k3 | **1094** | **276** | 1010.7 |

同相位三次读数**一模一样**。净变化 nodes 0 / listeners 0，RSS +19.4 MB（每轮 GC 的情况下）。

**这一条同时废掉了 `change-summary-utils.ts:40` 的 `aggregatedChangeContentCache` 嫌疑**：它若真在无界累积，同相位的 nodes/listeners 不可能一个不差地回到原值，`backingStorageSize` 也不会纹丝不动。

#### ④ Blink 布局对象：同样零漂移

`Performance.getMetrics` 的 `Nodes` / `LayoutObjects` / `JSEventListeners` 与 DOM counters 完全同步，同相位（k0=953/881/280、k1=3097/2899/342、k2=604/525/246、k3=1094/977/276）三遍一致。

> **坑**：脚本末尾那句「净变化 Nodes +2003」是**假的**——基线取在 k3（1094），终点取在 k1（3097），差值纯粹是相位差。**任何「首尾相减」在循环采样里都必须先对齐相位**，否则必然得出假泄漏。这一坑本轮踩了一次，记录在此。

CSS 侧也干净：`bgImage=1 blur=3 boxShadow=10 willChange=6`，没有会在每轮切换里重新生成离屏 surface 的东西。

#### ⑤ Private 是真提交，不是工作集虚高

`EmptyWorkingSet` 把工作集刷回 standby：

```
之前  WS=1004.9  Private=978.7  Paged=978.7
之后  WS=  11.1  Private=978.7  Paged=978.7
WS -993.8 MB   Private 0.0 MB
```

**Private 一点没降**。所以这 978 MB 不是「碰过但没占着的页」，是真 committed。§5.12.11 里「449 MB 里仅 ~30 MB 常驻物理页」的观察在这里不适用——那个进程和这个进程的 Private 是两个量级。

#### ⑥ 本轮唯一站得住的斜率：+1.6 MB/轮

| 条件 | 斜率 |
|---|---|
| 不强制 GC | **+11.5 MB/轮** |
| 每轮强制 GC | **+1.6 MB/轮** |

10.6/11.5 ≈ 92% 的增长是**可回收垃圾的积压**，不是泄漏。真泄漏只有约 1.6 MB/轮，比 §5.12 报的 1.26 MB/次同量级——但 §5.12 的 1.26 MB/次是在**没有对齐相位、没有每轮 GC** 的条件下测的，可信度要打折。

#### ⑦ 但「810 MB 记账外内存」必须解释

V8 165 MB、Blink 计数干净、DOM 干净、Private 978 MB。差额 810 MB 在 `PartitionAlloc` / Skia / 字体缓存这一层。**本轮无法直接测量它**（WebView2 是 release 版，`native-heap-profile` 拿不到符号）。

最可能的解释，而且这次有旁证：**renderer 7916 是被前面 `plateau-test` 推到 1068 MB 峰值的那一个**。PartitionAlloc 的三层结构（SuperPage → SlotSpan → Slot）决定了它**几乎不把 SuperPage 还给 OS**——即使所有 slot 都空了，SuperPage 也会留在 `empty` 链表里等复用。这就是分配器的高水位。

**所以 §5.12 的 1.26 MB/次里，很可能有相当一部分是「高水位被后续测量继承下来」，而不是当轮真实分配。**

#### 下一步（必须做，否则前面所有斜率都不可信）

1. **重启一个干净 renderer**，从 ~250 MB 底噪开始重测同一条曲线。若斜率仍是 1.x MB/次，泄漏坐实；若斜率显著变小，则 §5.12 的结论要按「高水位」重写。
2. 测**封顶行为**：干净实例上连切 300 次，看是否在某个水位平台化。已确认「无上界」的那次也是在污染实例上做的。
3. 只有在①②都做完之后，才谈具体代码持有者。现在去改 `aggregatedChangeContentCache` 属于瞎改——数据已经表明它无罪。

**方法论沉淀（写进 §6）**：判断 Chromium renderer 的内存，必须同时看五个账户，缺一不可——

| 账户 | 工具 | 管什么 |
|---|---|---|
| `usedSize` | `Runtime.getHeapUsage` | V8 活对象 |
| `backingStorageSize` | 同上 | ArrayBuffer / TypedArray |
| `embedderHeapUsedSize` | 同上 | Blink 包装的 JS 对象 |
| `Nodes` / `LayoutObjects` | `Performance.getMetrics` | Blink DOM 与布局树 |
| `Private` + `EmptyWorkingSet` | PSAPI | 真提交 vs 工作集虚高 |

五者都干净、而 RSS 仍高 ⇒ **去查分配器高水位和进程年龄，别去查业务代码**。

### 5.12.13 T-089 排除矩阵：200 次切换无衰减，锁定「按次计费」的真泄漏（2026-11-06 凌晨）

这一轮把 §5.12 的模糊结论收紧成一张完整的排除表，并给出统计判据。

**采样前提（必须写清，否则数据不可比）**

| 项 | 值 |
|---|---|
| 壳 | `target\debug\wishful-work.exe`（干净重启，非压测污染实例） |
| renderer | 冷启动底噪 WS 225 / Private 175 MB |
| 数据 | `.wishful-claw-tauri-dev`（dev 库） |
| 每轮动作 | 点击会话 → 等 800 ms → `HeapProfiler.collectGarbage` |
| 判据 | 线性回归斜率 + R² + 残差 σ，**不用首尾相减** |

**发现一：切换会话是真的线性泄漏，点同一个会话不收费**

| 模式 | 次数 | 斜率 | R² | 判定 |
|---|---|---|---|---|
| 点同一个会话（对照） | 40 | **−0.010 MB/次** | 0.38 | 纯点击免费 |
| 两会话互切 | 40 | **+1.487 MB/次** | **0.978** | 真泄漏 |
| 四会话循环 | 40 | +1.334 MB/次 | 0.980 | 真泄漏 |

对照组 σ 只有 0.1 MB，说明测量本身非常干净；信号 1.49 MB/次是噪声的十几倍，不可能是一次性成本。

**发现二：200 次切换，四段斜率不衰减 —— 不是分配器高水位**

这是本轮最关键的一条。分配器高水位与真泄漏在前 40 次里**看起来完全一样**，唯一区别是斜率会不会随轮次衰减：

| 段 | 区间（Private） | 斜率 | R² |
|---|---|---|---|
| 1 | 355 → 416 MB | 1.202 MB/次 | 0.965 |
| 2 | 416 → 488 MB | 1.369 MB/次 | 0.977 |
| 3 | 488 → 555 MB | 1.304 MB/次 | 0.992 |
| 4 | 555 → 619 MB | 1.279 MB/次 | 0.994 |

末段/首段 = **1.06**。200 次切换 Private 355 → 618 MB（+263 MB），全段 R² **0.999**。

⇒ **无上界，真泄漏。** 同时也确认了「进程年龄」不是解释项（这是刚重启的干净实例）。

**发现三：与内容量无关（这条推翻了「大数据搬运」的直觉）**

互切的两个会话载荷只有 **0.1 MB**（16 行 / 2 行纯文本），却稳定 +1.3 MB/次。
而单独测 48.7 MB 的大会话 `db/messages-list`，15 次重复，斜率 **−0.028 MB/次（R²=0.01）**。

⇒ 付费的不是数据量，是**「换一套消息列表」这个动作本身**。

**完整排除矩阵**

| 方向 | 测法 | 结果 | 结论 |
|---|---|---|---|
| V8 普通堆 | `Runtime.getHeapUsage.usedSize` | 52~88 摆动，无趋势 | 无罪 |
| ArrayBuffer | `backingStorageSize` | 恒 27 MB | 无罪 |
| Blink 包装对象 | `embedderHeapUsedSize` | 85~106 摆动 | 无罪 |
| DOM 节点 | `Memory.getDOMCounters` + `Performance.getMetrics` | 同相位精确回到 957/3130/604/1094 | 无罪 |
| 事件监听器 | 同上 `jsEventListeners` | 281/341/246/276 精确循环 | 无罪 |
| 布局对象 | `Performance.getMetrics.LayoutObjects` | 881/2899/525/977 精确循环 | 无罪 |
| detached DOM | `DOM.getDetachedDomNodes` | 恒为 1 | 无罪 |
| 样式表 | `document.styleSheets.length` | 恒为 2 | 无罪 |
| CSS 特效 | 注入 `filter/backdrop-filter/box-shadow/will-change: none` | 1.640 → 1.520 → 1.350（三段持平） | 无因果 |
| 布局+绘制 | 消息区 `display:none` | 1.500 → 1.225 → 1.088（只降 18%） | 非主因 |
| IPC 零载荷 | `worker/ping` × 40 | −0.0028 MB/次（R²=0.04） | 无罪 |
| IPC 小载荷 | `db/sessions-list` × 40 | +0.0044 MB/次（R²=0.03） | 无罪 |
| IPC 中载荷 | `db/messages-list` × 40 | −0.0060 MB/次（R²=0.05） | 无罪 |
| IPC 大载荷 | 48.7 MB 会话 × 15 | −0.028 MB/次（R²=0.01） | 无罪 |
| 内核对象 | 线程 / 句柄 / GDI | 32→32 / 402→405 / 0→0 | 无罪 |
| 容器几何 | `scrollHeight` / `minHeight` / 内层 height | 10701↔5958 精确循环，minHeight 恒 none | 无罪 |
| Oilpan 惰性 GC | 静置 45 秒不碰页面 | 只回落 2.9 MB（占增长 8%） | 不是惰性 |
| 工作集虚高 | `EmptyWorkingSet` | Private 978.7 一点不降 | 真提交 |

**剩下的是什么**

所有**可测量**的账户都干净，但 Private 每次切换稳定 +1.3 MB、200 次不衰减。
数据指向的唯一区间是「Blink 为每个新 DOM 子树分配的、不随节点释放归还的原生块」，
也就是 **PartitionAlloc 里 Blink 分区（DOM/Layout/Style 的 backing）的持续增长**，
但它的**对象级归属尚未定位**——因为 WebView2 是 release 版，原生栈拿不到符号。

**下一轮唯一该做的事**：用 `Memory.getAllTimeSamplingProfile` / `Memory.getBrowserSamplingProfile`
拿 Chromium 自带的 memory-infra 采样（带分配栈），它按 Blink 分类给出归属，
是唯一能把「1.3 MB/次」落到具体 subsystem 的仪器。常规的所有计数器都已用尽。

**本轮抓获的两个方法论错误（已写入 §6）**

1. **点击未命中会静默产出假数据**。`payload-correlation-test` 想测「重会话」，
   但侧栏只渲染 4 个会话、`db/sessions-list` 返回 10 个，重的那个不在 DOM 里，
   `clickByTitle` 全部返回 `miss`，脚本没检查返回值，于是打印出「重会话 −0.042 MB/次」。
   **凡是按文本定位元素的操作，必须校验命中，不中即中止。**
2. **`Memory.forciblyPurgeJavaScriptMemory` 会打死 WebView2 的执行上下文**，
   之后连 `1+1` 都返回 undefined，`Page.setWebLifecycleState` / `bringToFront` 都救不回来，
   只能重启壳。它确实能触发 Oilpan，但**不能用在循环里**；循环里只敢用
   `HeapProfiler.collectGarbage` + 静置观察。

### 5.13 T-089 收口：根因是 React 19 dev 构建的 performance timeline 无界累积（2026-11-06 上午）

§5.12.13 的排除矩阵把所有**计数器账户**都判了无罪，并预言「下一轮唯一该做的」是拿带符号的分配栈。这一轮换了仪器，结论落在了一个此前完全没被怀疑的地方：**浏览器 performance 时间线**。

#### ① 换仪器：堆快照 diff 直接点名持有者

`HeapProfiler.takeHeapSnapshot` 分片拉全量快照，按 `snapshot.meta.node_fields` 解析 `type/name/self_size`，两次快照相减。

| 项 | 快照 A | 快照 B（切 15 次后） | 差 |
|---|---|---|---|
| 对象总数 | 1,394,021 | 1,410,332 | +16,311 |
| `self_size` 合计 | 145.2 MB | 147.1 MB | +1.9 MB |
| **`PerformanceMeasure`** | — | — | **+16,313 个（1.99 MB）** |
| `code` | — | — | +74（0.01 MB） |
| 其他构造器 | — | — | ≈0 |

**15 次切换 ≈ 1088 个 `PerformanceMeasure`/次**。所有其他构造器几乎纹丝不动。

> 为什么前一轮的计数器看不出来：`PerformanceMeasure` 的 `self_size` 很小（每个 ~128 B），真正的成本在 Blink 侧为每条 entry 分配的 native 结构。V8 账户只看到 +1.9 MB，而进程 Private 同期 +124.6 MB。

#### ② 实测量级：50 万条、418 MB

```
performance.getEntriesByType('measure').length = 497,372
performance.getEntriesByType('measure') 按 name 聚合（前 5）：
  31312  ​PopperProvider
  24972  ​Popper
  24972  ​ForwardRef(PopperAnchor)
  23280  ​MenuProvider
  19015  ​Primitive.div
```

名字前那个不可见字符是 **U+200B 零宽空格**，React DevTools/React dev 构建的埋点约定。

消融实验（同一 PID，直接调 API）：

| 动作 | Private | 差 |
|---|---|---|
| 基线（499,667 条 measure） | 783.5 MB | — |
| `performance.clearMeasures()` + GC + 静置 1.5 s | **365.4 MB** | **−418.1 MB** |
| 清空后再切 20 次 | 365.4 → 366.8 | **+0.471 MB/次，R²=0.23** |

**一次清空释放 418 MB，且斜率从 ~1.2 MB/次掉进噪声。** 这是整条 T-089 链上第一个「消掉它，斜率就消失」的因果证据。

#### ③ 调用栈：`react-dom_client.js` 的 dev-only 分支

包装 `Performance.prototype.measure` 记 `Error().stack`，切一次会话抓 120 条：

| 次数 | 调用方 |
|---|---|
| **102** | `logComponentRender` → `commitPassiveMountOnFiber` |
| 6 | `logComponentTrigger` → `recursivelyTraverseMutationEffects` |
| 6 | `logComponentTrigger` → `recursivelyTraversePassiveUnmountEffects` |
| 3 | `logComponentTrigger` → `commitLayoutEffectOnFiber` |
| 2 | `prepareFreshStack` → `renderRootSync` |

名字样本：`​DropdownMenu / ​HoverCard / ​PopperProvider / Mount / Update / Unmount / Cascading Update`。

生产包核对（`tauri/dist-renderer/assets/theme-presets-mlLK79Tc.js`，即 `react-dom-client.production.js`）：

```
logComponentRender:    False
logComponentTrigger:   False
U+200B prefix:         False
performance.measure:   False
```

⇒ **这是 React 19 dev 构建专属行为，生产包不含。** 它不是我们业务代码的泄漏，也不是 Blink 的固定成本。

#### ④ 修复：给时间线加上限

新增 `src/renderer/src/lib/perf-timeline-guard.ts`，在 `main.tsx` 紧随 error logger 安装：

- 只在 `import.meta.env.DEV` 生效，生产构建直接返回
- `requestIdleCallback` 轮询，最快每 3 s 采样一次 `performance.getEntries().length`
- 超过 **20,000 条** 就 `clearMarks()` + `clearMeasures()`（全仓无其他代码依赖这些 entry，`streaming-perf.ts` 用自己的有界采样，上限 800 条，不受影响）
- 暴露 `window.__perfTimelineGuard = { cap, lastLength, trims }` 供 CDP 验证

#### ⑤ 验证：切换不再计费，静置回到基线

`post-fix-settle.mjs`，热机 10 次后测 60 次切换 + 60 秒静置：

| 阶段 | Private | 说明 |
|---|---|---|
| 基线（热机后 GC） | 445.2 MB | — |
| 切 60 次 + GC | **446.6 MB** | **+1.4 MB** |
| 静置 +60 s（每 10 s GC 一次） | **444.6 MB** | 比基线还低 0.6 MB |

守卫状态：`{"cap":20000,"trims":12}` —— 60 次切换期间触发 12 次裁剪。

对照修复前同口径：切 20 次 **+34.4 MB**，静置 45 秒只回落 2.9 MB（**8%**）。

120 次长序列（`post-fix-longrun.mjs`）：总体 1.351 MB/次但 **R² 只有 0.472**，末半段斜率为 **−1.746 MB/次**，时间线 max 20,974 → 单次跌到 332。曲线从「线性无上界」变成**有界锯齿**。修复前基线是 **1.307 MB/次，R²=0.999，末段/首段 1.06**。

#### ⑥ 保留项与边界

- 22,000 条上限仍有锯齿振幅（20k entry ≈ 十余 MB 的 native 结构），但**有上界**，不再是 200 次不衰减的线性增长。
- 本修复仅覆盖 dev 构建。**生产包本来就没有这条泄漏**，不需要额外处理。
- 兄弟反馈的「反复截图/读图冲到 2–4 GB」是另一条链路（图片解码位图），与本条无关，仍未处理。
- `§5.12` 系列里「1.26 MB/次」的定性现在可以精确化：**其中绝大部分就是这套 measure 累积**，不是 PartitionAlloc 高水位，也不是 Blink 的 DOM 分配。

#### ⑦ 方法论沉淀（新增两条）

1. **「所有计数器都干净」不等于「没有持有者」**。`PerformanceMeasure` 在 V8 账户里几乎不可见（self_size 极小），在 native sampler 里也抓不到（该采样在 WebView2 上只回 `<V8 Heap>` 一个桶，覆盖 712 MB 里的 56 MB）。**堆快照 diff 是这一轮唯一能点名的仪器**，以后查「计数器干净但内存涨」优先上它。
2. **排查顺序应该是「先证伪框架/库，再查业务代码」**。这轮之前一直在 React 业务组件和 Blink 分配之间来回，实际根因在 React dev 构建的埋点。**纯手工 DOM 装卸 40 轮零增长（R²=0.00）** 这一条早就该把嫌疑从 Blink 引开，但当时没顺着「那还剩什么在每次渲染都跑」继续问。

### 5.14 T-092 模块级缓存审计：`aggregatedChangeContentCache` 无界持有完整文件内容（2026-11-06 上午）

§5.13 修掉 measure 之后，顺手把 renderer 侧所有**模块级 `Map` / `Set`** 过了一遍——这类容器是强引用，GC 碰不到，只要有写无删就是慢性泄漏。

#### 审计口径

`grep` 出 renderer 全部 `^(const|let) X = new (Map|Set|WeakMap)` 共 90 余处，逐个分类：

| 类别 | 处理 |
|---|---|
| `WeakMap`（`transcript-utils`、`image-block-source`、`MessageList/utils`） | 天然安全，跳过 |
| 常量集合（`*_TOOL_NAMES`、`SETTINGS_TABS` …） | 有限枚举，跳过 |
| 有显式上限（`debug-store.ts` 80、`use-image-display-src.ts` 200） | 已修过，跳过 |
| 有 finally/delete 清理（`messageUpsertChains`、`sessionCreatePromises`） | 逐个核对确认正常 |
| **只写不删** | 见下 |

#### 只写不删的两处

**① `change-summary-utils.ts:40` `aggregatedChangeContentCache` —— 真风险，已修**

- 值是 `Promise<LoadedChangeContent>`，里面是 `beforeText` / `afterText` → **完整文件前后内容**。改一个 5 MB 源文件 = 两条 5 MB 字符串。
- 全仓只有 3 处引用（声明 / get / set），**没有任何 delete 或 clear**。
- 上一轮判它「无罪」的依据是「同相位 DOM 计数精确回到原值」——那只证明 DOM 没涨，**不能证明这个 Map 没涨**。§5.13 确认 418 MB 来自 measure 后，这条嫌疑反而没被排除过。

修复：加 `AGGREGATED_CHANGE_CACHE_LIMIT = 64` 的 LRU，命中时 `delete + set` 刷新顺序，写入走 `rememberAggregatedChangeContent()` 淘汰最旧。

**为什么淘汰是安全的（这条必须先确认再改）**：`useAggregatedChangeSummaries` 拿到结果后只在 state 里留 `{added, deleted}` 两个数字，全量文本用完即弃；且 `pending` 已按 `token` 过滤，同一份改动只请求一次。淘汰的唯一代价是「同一改动隔很久再次出现」时多一次 `agent/changes/diff-content` IPC。

**② `compression-status-registry.ts:3` `knownCompressionOperations` —— 低风险，暂不动**

无上限、按 `operationId` 累加，但每条只有几个短字符串（`status` / `displayAnchor` 等）。一次压缩一条，几个月也就几千条、几百 KB。**记在这里，等有实证再说，不为了「干净」去改没数据支撑的地方。**

#### 验证

| 项 | 结果 |
|---|---|
| `npx tsc --noEmit -p tsconfig.web.json` | exit 0，0 error |
| 页面重载健康检查 | 标题 `Wishful Work`、正文 6433 字符、侧栏 4 会话、消息节点 11 |
| 控制台/未捕获错误 | **0 条** |
| 时间线守卫 | `{"cap":20000,"trims":0}`，第 5.13 节修复仍在生效 |

> 说明：这条缓存的增长依赖「会话里改过多少文件」，没法用切换会话的脚本直接复现，所以本轮只做静态审计 + 编译/运行健康验证，**不宣称实测斜率**。真要量化，得构造一个反复改大文件的 agent 会话——留作以后。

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
| 「所有计数器都干净 ⇒ 没有持有者」 | **假的**。`PerformanceMeasure` 的 `self_size` 每个只有 ~128 B，V8 账户看不见，加起来却是 418 MB。堆快照 diff 才能点名。见 §5.13 |
| native heap sampler 能给符号 | **本机不能**。WebView2 上 `Memory.getSamplingProfile` 只回一个 `<V8 Heap>` 桶（712 MB 里只覆盖 56 MB）。见 §5.13 |
| 「切换会话涨内存」是业务代码泄漏 | **先怀疑框架 dev 构建**。React 19 dev 每次渲染写 `performance.measure`（`logComponentRender`）且永不清理，生产包没有。先证伪库再查业务。见 §5.13 |
| 清空 performance 时间线会伤到应用 | **不会**。全仓只有本次新增的守卫调用 `clearMeasures`；`streaming-perf.ts` 自建有界采样（上限 800），不依赖时间线 |
| 「同相位 DOM 计数回到原值 ⇒ 那个 Map 无罪」 | **推不出来**。DOM 计数只反映 DOM；模块级 `Map` 的强引用与 DOM 无关。`aggregatedChangeContentCache` 就是这么被误判了一轮。见 §5.14 |
| 模块级 `Map` 只要带「缓存」字样就不用管 | **要看有没有 delete**。`grep` 出 90 余处，只有 2 处是只写不删。有写无删 + 强引用 = 慢性泄漏。见 §5.14 |
| 在 `~/.wishful-claw-tauri-dev/logs/*.log` 里搜 worker 的 WARN，搜不到 ⇒ 功能没生效 | **读错文件了**。`WorkerLog.Write` 是 `Console.Error.WriteLine`（`Core/Protocol/WorkerLog.cs`），worker 日志走 **stderr**，被 `npm run dev:tauri` 重定向到 `.wishful-claw/notes/dev-tauri.log`。`logs/` 里只有**壳自己**的内存采样行（`role=worker`）。就因为这个，T-040 被误判成「从未触发」一轮。见 `tauri-memory-verification.md` §5.1.1 |
| 造负载时 `sessionCount` 恒为 0 ⇒ 探针失效或壳建不了会话 | **先看 provider 有没有 429**。会话条目在发消息那一刻建立，但 agent 循环可能因上游不可用跑不完。2026-11-07 那次是 `opencode-go` 返回 `HTTP 429 upstream overloaded`、重试到 16/20。换可用 provider 后 4 秒就建成。 |
| 「`reason=idle` 零条 ⇒ 时间闸没生效」 | **是阈值 2 小时太长了，不是没生效**。T-138 给了覆盖口 `WISHFUL_CLAW_SESSION_IDLE_MS`，用 5 秒一跑就命中。另注意：验时间闸必须同时把 `WISHFUL_CLAW_SESSION_MAX_RETAINED` 顶大（如 100），否则容量闸会先砍掉同一个 key，日志里分不清是谁干的。见 `requirements/T-138.md` |
| 把阈值调小就够了，扫描周期不用管 | **不够**。`Program.cs` 的 Timer 原写死 10 分钟，阈值调到 5 秒后「阈值过了、扫描没到」，读数说明不了问题。T-138 把周期改成 `min(10 分钟, 阈值/4)`。见 `requirements/T-138.md` §2.1 |
