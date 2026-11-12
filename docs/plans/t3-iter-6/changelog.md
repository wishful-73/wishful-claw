# t3-iter-6 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-5/changelog.md`](../t3-iter-5/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 12:20 开迭代

base = t3-iter-5 收尾提交（`v1.0.7`），分支 `dev/t3-iter-6`，新增需求从 T-300 起。

接手 6 条（T-248 / T-297 / T-299 / T-284 / T-271 / T-265），顺位见 plan §三：
先把最确定的 T-299 清掉，再收口 T-297 的四个裁定点，然后才动 T-248 的代码。

### 上一迭代的尾巴：推送没推上去

t3-iter-5 收尾时 `main` 合并（`885f798`）和 tag（`work-auth-restore-20261112`）都已在本地完成，
但**推送失败**：直连 `Connection was reset`，代理 `127.0.0.1:7897` 未监听（`Test-NetConnection` 为 False）。

网络恢复后补两刀：

```
git push origin main
git push origin work-auth-restore-20261112
```

`origin/main` 当前落后 **11 个提交**。这不是第一次 —— AGENTS.md「推送与远程」那节就是为这件事写的。
