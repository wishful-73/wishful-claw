# t3-iter-7 dev 实例实测反馈

> 状态：**📋 本轮实测 · 待处置**（2026-11-17 14:2x 初版）
> 提交方：**dev 实例**（被观测对象，非主仓开发者）
> 环境：`HEAD aefdf69` / 分支 `dev/t3-iter-7` / 版本 `2.0.1`（`package.json` 与 `src/tauri/tauri.conf.json` 一致）
> 关联：T-336 / T-339 / T-340 / T-341 / T-343 / T-344 / T-345 / T-346 / T-347 / T-348 / T-349 / T-350 / T-351 / T-352 / T-353 / T-354 / T-363 / T-364
> 性质：**只观测，不改代码。** 仓库源码一行未动；写盘只发生在 `.wishful-work-dev/notes/t7-probe/` 探针与本文件。

---

## 一、这份文档是什么

t3-iter-7 登记了 T-336 ~ T-364 共 29 张单，其中一大批状态是「已修复 · 待真机复测」。dev 实例是唯一能把这些改动**真跑一遍**的位置，所以按各单自己的验收判据逐条执行，把结果原样交回。

**只测能在实例内执行的。** 需要人手按键、需要正式安装包、需要真实登录、需要控制面板列宽的，一律列进 §十二，不猜、不代判。

本轮最重要的结论在 **§四**：T-345 标称已修，但真机仍然漏出包装段 —— 而且漏出的形态是它没覆盖的那一种。

## 二、环境基线

| 项 | 值 |
|---|---|
| 分支 / HEAD | `dev/t3-iter-7` / `aefdf69` |
| 版本 | `2.0.1` |
| 壳 | Tauri（本迭代首次切换后的壳），dev 实例自身 |
| CDP | `:9334`（`WISHFUL_CLAW_CDP_PORT`） |
| 探针目录 | `.wishful-work-dev/notes/t7-probe/` |

## 三、结论总表

| 单 | 判定 | 位置 |
|---|---|---|
| **T-345** | ❌ **真机复现：包装段整段漏出（锚点被重绘吃掉）** | §四 |
| **T-336** | ⚠️ 判据 1 字面过，但**原因是 token 被覆盖，不是被剥离** | §四.4 |
| **T-346** | ⚠️ `>$>` 形态已修，`>>` 与行中 `> echo` 形态**未覆盖** | §五 |
| **T-339** | ⏳ 列宽不可控（40/60/80/100/120 需面板配合），只观察到残影形态 | §五 |
| **T-340** | ✅ 行尾空格逐字节保留、哨兵行删除不留空行 | §七 |
| **T-343** | ✅ `reused` 两种分支都返回、note 提到 tail 起点 | §六 |
| **T-341** | ✅ miss 指向分歧行，`·` 可视化空白 | §十 |
| **T-344** | ✅ 忽略行尾空白命中并标记 | §十 |
| **T-347** | ✅ 带 BOM 的 `.ps1` 连改两处无假冲突，BOM 保住 | §十 |
| **T-349** | ✅ `edits[]` 与 `old_string` 互斥报错 | §十 |
| **T-348** | ✅ 越界 / 空文件 / 截断提示 | §九 |
| **T-350** | ✅ `limit=0` / `context_lines=-1` 报错 | §八 |
| **T-351** | ✅ 空目录明说 | §九 |
| **T-352** | ⚠️ 小结果不截断正确；32 KB 总闸未触发（见 §九.3） | §九 |
| **T-353** | ✅ `memory_*` 参数校验 | §八 |
| **T-354** | ✅ `cwd` 不存在时不执行 | §八 |
| **T-363** | ✅ `experiments/` 与 `out/` 都不存在 | §十一 |
| **T-364** | ✅ 体积 7.17 GB、`incremental` 0.00 GB、dry-run 不动文件 | §十一 |

---

## 四、T-345 真机复现（本轮最重要）

### 4.1 单据口径

T-345 状态 `✅ 已修复`（2026-11-16 22:35），判据 1 要求「上表四种形态**全部** `LEAK` → `ok`」。它的四种形态全部含 `Write-Output ("__WC_DONE_…` 这段**旧包装**。

### 4.2 复现步骤

同一个终端 session（`term-e123e50b-14cb-478f-bf5e-e7bfc1671ef9`）连发四次 `Terminal start`，命令都是 `echo reused-probe-A`：

| 次 | `reused` | tail 是否干净 |
|---|---|---|
| 1 | `false` | ✅ 干净 |
| 2 | `true` | ✅ 干净 |
| 3 | `true` | ❌ **漏出包装段** |
| 4 | `true` | ❌ **漏出包装段** |

### 4.3 实测帧（原样，未加工）

第三次 `start` 的 `tail`：

```
echo reused-probe-A ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif (
echo reused-probe-A :LASTEXITCODE = $null; echo reused-probe-A 
reused-probe-A
PS D:\claw\wishful-work>
```

第四次 `start` 的 `tail`：

```
echo reused-probe-A ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif (
echo reused-probe-A > echo reused-probe-A 
reused-probe-A
PS D:\claw\wishful-work>
```

两帧里 `$wcok` / `$wccode` / `$wcres` / `$LASTEXITCODE` 都是包装脚本的内部变量，本来不该让模型和用户看到。

### 4.4 为什么正则没拦住 —— 与 T-336 判据 1 的关系

`src/shared/terminal-sentinel.ts` 的 `ECHO_WRAPPER_PATTERN` 把 `__WC_DONE_[0-9a-f]{16}__` 当**唯一锚点**，前面那些包装碎片（`$wcok = $?`、`$wccode = $LASTEXITCODE`、`if ($null -ne …`、`Write-Output ("`）全部写成**可选**前缀，靠「向左尽量多吃」套上去。

于是：

- 回显里**token 还在** ⇒ 正则从 token 往左吃，整段干净；
- 回显里**token 被折行重绘整个覆盖掉** ⇒ 锚点不存在，**一个可选前缀都吃不到**，整段漏出。

上面两帧正是第二种：第一行断在 `elseif (`，第二行被重绘成了 `echo reused-probe-A :LASTEXITCODE = $null; …`（第三帧）或 `echo reused-probe-A > echo reused-probe-A`（第四帧），`__WC_DONE_` 那段**在缓冲区里已经不存在了**。

源码注释第 79 行预见过「甚至只剩 `Write-Output ("__WC_DONE_<token>__:`」—— 那种情况 token 还在，能救。本轮实测是**连 token 一起没了**，不在覆盖范围。

### 4.5 与 T-336 判据 1 的关系（别把它当通过）

T-336 判据 1 是「每次 `read` 的输出里**不含** `__WC_DONE_`」。本轮字面上过了 —— 但**通过的原因不是剥离成功，而是 token 被重绘覆盖了**。

也就是说：这条判据在「token 被吃掉」的帧上会**假通过**。建议判据补一条：回显里也不许出现 `$wcok` / `$wccode` / `$wcres` / `$LASTEXITCODE` 这些包装内部变量 —— 那才是「包装段对模型不可见」的真正判据。

### 4.6 复现性

- 第 3、4 次**连续两次**复现，token 不同（`reused:true` 分支）。
- 第 1、2 次干净 ⇒ **时序相关**，与 T-336 记的「首跑先等缓冲安定、re-type 写完立刻读」同一机理。
- `read` 之后取不到残渣（返回空）⇒ 泄漏只在那一帧的 `tail`，不留在缓冲。

### 4.7 建议（不代做，交主仓裁定）

1. 锚点不能只靠 token。可考虑「整行只含包装词汇、且不含用户命令」的兜底规则，或对 `reused:true` 分支的 tail 做**行级白名单**（只保留用户命令回显 + 输出行）。
2. 补一条真机明文用例：把上面 4.3 两帧原样拷进 `tests/terminal-sentinel/program.ts`，作为回归护栏。
3. 判据 1 补「包装内部变量不可见」的断言（见 4.5）。

---

## 五、T-346 / T-339 的 `>` 形态

T-346 判据 1 是 `PS <path>>$> echo x` ⇒ 输出里没有第二个 `$>`。对应实现是 ③b：

```ts
.replace(/^(PS [^\r\n]*?>)\$[A-Za-z]{0,3}> /gm, '$1')
```

它要求真提示符后面**有一个 `$`**。本轮实测到的两种形态都够不着：

| 形态 | 出处 | ③b 是否命中 |
|---|---|---|
| `PS D:\claw\wishful-work>> echo reused-probe-A ` | 首次 `start` 的 tail | ❌ 中间没有 `$` |
| `echo reused-probe-A > echo reused-probe-A` | 第四次 `start` 第二行 | ❌ 不在行首 `PS`，是行中 |

⇒ `>$>` 那条修好了，但 PSReadLine 有时**只多画一个 `>`**（不画 `$`），这条路径没覆盖。T-339 的判据 1（五种列宽下不以 `$>` / `$g>` 开头）本轮**无法执行** —— 面板列宽由 UI 决定，dev 实例改不了。

## 六、T-343 `reused` 回执 ✅

| 判据 | 实测 |
|---|---|
| 1. 回执里一定有 `reused`（true / false 都给） | ✅ 新建分支 `"reused":false`；复用分支 `"reused":true` |
| 2. 复用分支的 note 提到 tail 可能以上一轮开头 | ✅ `The command had finished in this terminal, so it was typed into the existing shell again. The tail starts where your last read stopped, so it may begin with output from the earlier run.` |

## 七、T-340 行尾空格 ✅

命令 `node -e "process.stdout.write('TRAIL-A   \nTRAIL-B   \n')"`，`read` 回来：

```
TRAIL-A   
TRAIL-B   
PS D:\claw\wishful-work> 
```

- 判据 1 ✅ 每行末尾三个空格**逐字节保留**。
- 判据 2 ✅ 哨兵行删除后不留空行（`TRAIL-B` 与提示符之间没有多出空行）。

## 八、参数边界（T-350 / T-353 / T-354）✅ 8/8

| 调用 | 回执 |
|---|---|
| `Grep limit:0` | `limit must be at least 1 (got 0). Omit it to use the default 500.` |
| `Grep context_lines:-1` | `context_lines cannot be negative (got -1). Use 0 for no context, or a positive number of lines.` |
| `Glob limit:0` | `limit must be at least 1 (got 0). Omit it to use the default 100.` |
| `Bash cwd` 不存在 | `Bash: working directory does not exist: D:\claw\wishful-work\this-dir-does-not-exist-xyz. The command was not run — fix the path, or omit 'cwd' to use the session working folder.` |
| `memory_search limit:0` | `'limit' must be at least 1 (got 0). Omit it to use the default 10, or pass a value between 1 and 50.` |
| `memory_search limit:-3` | 同上（负数同样拦住） |
| `memory_update status:"archived"` | `'status' must be 'active' or 'deprecated' (got "archived").` |
| `memory_update priority:"urgent"` | `'priority' must be one of permanent, lasting, standard, ephemeral (got "urgent").` |

T-350 判据 2/3/4/9 由此覆盖；判据 5/6（大文件字符上限截断必须明说）与 8/10/11（Glob 截断明说）见 §九.3。

## 九、Read / LS / Grep（T-348 / T-351 / T-352）

### 9.1 T-348 Read 边界 ✅

| 场景 | 回执 |
|---|---|
| `offset:9`（文件 8 行） | `offset 9 is past the end of …: the file has 8 line(s). Nothing was read.` |
| 空文件 | `[empty file]` |
| `big.txt limit:5`（2600 行） | `[showing lines 1-5 of 2600; continue with offset=6]` |
| `offset:9999` | 越界报错（首测误判为 `File not found`，原因是 Read 与造文件在同一 turn 并行发出、Read 先跑；文件实际存在，非缺陷） |

### 9.2 T-351 LS ✅

- 空目录 → `(empty directory — no files or subdirectories)`。
- 正常目录 → 列出条目与 `[DIR]`，不出现 empty 字样。

### 9.3 T-352 字节口径 ⚠️ 部分

- 搜 `zh-dense.txt`（400 行中文）命中 400 行，输出约 27 KB，**未被截断**，也没有截断提示 ⇒ 判据 4「小结果不许被截断」✅。
- **32 KB 总闸本轮未触发**：需要更大的命中集才能越过阈值。本轮不再造一次大输出（会把整段刷进会话），这条留待主仓用单测覆盖，或由主仓指定一个可接受的大样本再测。

## 十、Edit（T-341 / T-344 / T-347 / T-349）

| 单 | 实测 |
|---|---|
| **T-349** | `edits[]` + `old_string` 同给 → `edits[] cannot be combined with old_string. Nothing was written. Use one form per call: either edits[] (batch, disjoint changes in one go) or old_string/new_string (single change).` ✅ |
| **T-349 旁支** | `new_string` 与 `old_string` 相同 → `new_string must be different from old_string` ✅ |
| **T-341** | `oldText` 首行对、第 3 行错 → `The first line matches the file, but the next one does not (file line 5, your line 3)` + `file : ····}` / `yours: ········}` + `(the only difference is whitespace — count the leading spaces/Tabs)` ✅ 指向分歧行、空白可视化 |
| **T-344** | `oldText` 不带行尾空格打带空格的文件 → `"matchedIgnoringTrailingWhitespace":true`，成功 ✅；未被匹配的 gamma/delta 行尾两空格原样保留 |
| **T-347** | 带 BOM 的 `.ps1` 连改两处（`aaa`→`AAA`，再 `bbb`→`BBB`）→ 两次都成功、无假冲突 ✅；改完 `BOM=true`、`EF BB BF` 仍在、39 字节、CRLF=2 |

字节复核（`node` 读原始字节）：

```
bom.ps1 | bytes=39 | BOM=true  | CRLF=2 | loneLF=0 | CRCRLF=0
trail.cs| bytes=31 | BOM=false | CRLF=4 | loneLF=0 | CRCRLF=0   → "ALPHA\r\nBETA\r\ngamma  \r\ndelta  \r\n"
indent.cs|bytes=43 | BOM=false | CRLF=6 | loneLF=0 | CRCRLF=0   → T-341 miss 后一字节未动
```

## 十一、T-363 / T-364

### 11.1 T-363 退役 ✅

| 判据 | 实测 |
|---|---|
| 1. `experiments/` 与 `out/` 都不存在 | ✅ 两者 `exists=false` |

### 11.2 T-364 体积与 dry-run ✅

| 项 | 判据 | 实测 |
|---|---|---|
| `src/tauri/target` 总体积 | 清理后 ≈ 6.89 GB | **7.17 GB** |
| `debug/incremental` | ≤ 2.5 GB | **0.00 GB**（`incremental=false` 生效） |
| `.fingerprint/wishful-work-*` | 连起两次不增 | 基线 **3 个**（增量需重启壳才能测，本轮未测） |
| dry-run 不改文件 | 前后体积相同 | **7.17 GB → 7.17 GB** ✅ |

dry-run 报告（`node scripts/clean-cargo-junk.mjs`）：

```
[clean-target] dry-run  D:\claw\wishful-work\src\tauri\target
  当前版号：WishfulWork_2.0.1_（安装包只保留这一份）
  debug/.fingerprint     删  192 项，回收 0.1 MB
  debug/deps             删  222 项，回收 285.7 MB
  合计                   删  414 项，回收 285.8 MB
  （dry-run：什么都没删。要真删加 --apply）
```

数字比单据里的 ≈6 GB 小，是因为**已经 apply 过**（32.84 GB → 7.17 GB），现在只剩残余，属预期。

## 十二、本轮测不了的（不猜、不代判）

| 单 | 原因 |
|---|---|
| T-337 | `--nsis-only` 要全量重编（≈1m37s+），且属构建侧 |
| T-338 | `Alt+Space` 需真人按键 |
| T-356 | workbuddy 需登录 |
| T-357 / T-358 | 需人眼看界面 |
| T-361 | 需真实登录 |
| T-339 判据 1 | 需 40/60/80/100/120 五种面板列宽 |
| T-301 / T-323 / T-325 / T-328 | 安装器批，需正式包 |
| T-359 / T-360 | 已有主仓 11-17 11:0x 的 CDP 实测记录；本轮不重复 |
| T-364 增量判据 | 「连起两次 dev:full 后 fingerprint 不增」需重启壳，会打断被观测实例 |

---

## 十三、本轮的边界认账

- 仓库源码**一行未动**。写盘仅限 `.wishful-work-dev/notes/t7-probe/`（探针）与本文件。
- 探针文件保留未清：`big.txt` / `empty.txt` / `small.cs` / `zh-dense.txt` / `emptydir/` / `trail.cs` / `bom.ps1` / `indent.cs`。
- 终端探针 `term-e123e50b-…`、`term-8a7159e5-…` 均已 `stop`。
- 本轮**没有**往 `changelog.md` 追加流水 —— 流水由主仓写。
