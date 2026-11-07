# 静默失败清单（T-118）

> 2026-11-07 · 本仓 `wishful-work`
> 量具：`.wishful-claw` 里的运行时探针（CDP 9334，逐通道 invoke）

## 0. 一句话结论

**「报错」不可怕，「返回一个假成功」才可怕。**

壳的兜底逻辑会把未实现的 channel 猜成 `ns/sub` 发给 worker。worker 不认识时回的是：

```json
{ "error": "Unsupported method: launcher/get-config" }
```

**管道层面这是一次成功调用。** 渲染层拿到一个对象，`catch` 不触发，`result.ok` 也不是 `false`，于是把它当成业务对象读字段 —— 全是 `undefined`。用户看到「点了没反应」，日志里也没有异常。

CDP 实测 14 条分母外通道，**11 条是这种形态**。

---

## 1. 实测记录（2026-11-07 运行时）

| 通道 | 判定 | 返回 |
|---|---|---|
| `app:get-login-item-settings` | ✅ OK | `false` |
| `log:list-files` | ✅ OK | 真实文件列表 |
| `log:read-file` | ✅ OK | `null`（文件不存在，语义正确） |
| `launcher:get-config` | ❌ SOFT-FAIL | `{error: "Unsupported method: launcher/get-config"}` |
| `launcher:get-custom-apps` | ❌ SOFT-FAIL | 同上 |
| `launcher:get-everything-status` | ❌ SOFT-FAIL | 同上 |
| `launcher:get-es-status` | ❌ SOFT-FAIL | 同上 |
| `launcher:get-recent` | ❌ SOFT-FAIL | 同上 |
| `clipboard:get-config` | ❌ SOFT-FAIL | 同上 |
| `clipboard:get-history` | ❌ SOFT-FAIL | 同上 |
| `file-search:take-initial-keyword` | ❌ SOFT-FAIL | 同上 |
| `file-search:count` | ❌ SOFT-FAIL | 同上 |
| `file-search:query` | ❌ SOFT-FAIL | 同上 |
| `main-window:get-config` | ❌ SOFT-FAIL | 同上 |

**耗时全部 8–12 ms**，不是超时——它们真的「成功」返回了。

---

## 2. 修的是什么

**不是补这 11 个通道**（那是 T-072 的多窗口工程）。修的是**它们失败的样子**：

```rust
// bridge.rs 兜底段
match call_worker_mp(&state.worker, &guessed, args).await {
    Ok(value) => {
        if let Some(missing) = unsupported_worker_method(&value) {
            crate::log::log_from("bridge", &format!(
                "兜底猜错 {channel} → {guessed}：worker 不认识这个方法（{missing}）"));
            Err(format!(
                "channel `{channel}` 在壳侧没有实现（兜底猜成 `{guessed}`，worker 不认识）"))
        } else {
            Ok(value)
        }
    }
    Err(error) => Err(error),
}
```

渲染层的 `catch` 现在能接住了。可以 toast、可以报日志、可以显示「该功能未实现」，而不是假装成功。

### 判据收紧：只认前缀

```rust
fn unsupported_worker_method(value: &MpValue) -> Option<String> {
    // ...
    if text.starts_with("Unsupported method") { return Some(...) }
    return None;   // 业务错误原样透传
}
```

**worker 的业务错误也是 `{error: "..."}` 形状。** 误判成「通道不存在」会把真实错误篡改成一句无关的话，比原本的静默更糟。

---

## 3. 三条用例钉住判据

| 用例 | 挡什么 |
|---|---|
| `unsupported_method_is_detected` | 正常识别 |
| `business_error_is_not_mistaken_for_missing_method` | **最关键**：`Session not found` / `permission denied` / `cannot set unsupported method for this provider`（含关键词但不在开头）都不能误判 |
| `non_error_shapes_are_untouched` | 正常对象 / 非 map / `error: true` / 空 map 一律不归它管，且不能 panic |

写第三条用例时踩过一次：最初把 `"Unsupported method but not at start"` 放进「不该识别」的列表，测试 FAILED —— **那条字符串确实该被识别**（前缀匹配），是我写错了用例。改成 `"cannot set unsupported method for this provider"` 才是真正的反例。

> 测试抓到了我自己写错的用例，这比它抓代码 bug 更有价值 —— 说明判据是被理解了的，不是照抄的。

---

## 4. 剩下的 36 条分母外缺口

| 族 | 条数 | 状态 |
|---|---:|---|
| `launcher:*` | 17 | 未实现（需快速启动器窗口） |
| `clipboard:*` | 8 | 未实现（需剪贴板历史窗口） |
| `file-search:*` | 5 | 未实现（需文件搜索窗口） |
| 其他 | 6 | 部分未实现 |

**归 T-072。** 现在它们至少会明确报错，而不是静默假成功。

---

## 5. 下次怎么复查

```powershell
# 静态口径
node scripts/probes/ipc-gap-scan.mjs
node scripts/probes/ipc-gap-verify.mjs    # 12/12

# 运行时真伪（要壳在跑、CDP 9334 通）
node .wishful-claw/probe-rt.mjs
```

**静态报告说「有实现」，不等于运行时真能用**；静态说「缺口」，也不等于用户会看到错误。两者都要看。
