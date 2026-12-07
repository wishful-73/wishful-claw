namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// T-575：`terminalId` 失效时该记什么。
///
/// 2026-12-03 17:41 的现场已经过了：agent 手里的 `term-0c53d431` 会话中期 not found，
/// 同时段 worker 重启过，而日志里只有一句「not found」——分不清是
/// （a）worker 重启清了账本、（b）退出保留期到期被 prune、（c）id 本就不属于本进程。
///
/// 所以把「判据」和「写日志」拆开：这里是纯函数，能对着断言改；
/// 写日志那一头只负责把它交给 <c>WorkerLog</c>，不再自己拼字符串。
/// </summary>
internal static class TerminalDiagnostics
{
    /// <summary>
    /// 拼出那条诊断。三条判据一次带全：失效的 id、本进程启动指纹、当前账本的 id 清单。
    ///
    /// 为什么启动指纹是关键：重启后的 worker 启动时刻必然晚于会话建立时刻，
    /// 对一眼就知道是不是 (a)。没有它，账本为空也只能说明「现在没有」，说明不了「为什么没有」。
    /// </summary>
    /// <param name="where">出错的那条命令（`terminal/read` 等），便于分清是哪条通路失效的。</param>
    /// <param name="missingId">调用方带来的、账本里找不到的 id。</param>
    /// <param name="ledger">当前账本里的 id（已退出的一般带 `(exited)` 标记）。</param>
    /// <param name="startupFingerprint">本进程启动指纹，见 <c>WorkerStartup.DescribeStartedAt()</c>。</param>
    public static string DescribeMissingSession(
        string where,
        string missingId,
        IEnumerable<string> ledger,
        string startupFingerprint)
    {
        var ids = new List<string>(ledger);
        // 排序只为了让两次相同现场的日志能直接 diff；不排序也不算错，但对照时白费眼神。
        ids.Sort(StringComparer.Ordinal);

        var listing = ids.Count == 0 ? "(空)" : string.Join(", ", ids);
        return $"{where} not found: {missingId} | 本进程启动于 {startupFingerprint} " +
            $"| 账本 {ids.Count} 条: {listing}";
    }
}
