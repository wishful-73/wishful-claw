namespace WishfulClaw.Worker;

using System.Globalization;

/// <summary>
/// T-575：worker 进程的启动指纹。
///
/// 为什么需要它：2026-12-03 17:41 那次「agent 手里的 terminalId 会话中途 not found」，
/// 同时段 worker 重启过 —— 但日志里既没有启动时刻也没有进程 PID，事后无法判断
/// 旧 id 失效到底是被重启清空了账本，还是别的原因。
///
/// 把启动时刻做成一个**进程内常量**（静态只读，首次访问时取一次）就够了：
/// 它只回答一个问题 ——「这条 not found 发生在哪个 worker 实例里」。
/// </summary>
internal static class WorkerStartup
{
    /// <summary>本进程的启动时刻（本地时间，与日志时间戳同口径）。</summary>
    public static DateTimeOffset StartedAt { get; } = DateTimeOffset.Now;

    /// <summary>本进程 PID。重启前后的 PID 不同，对照日志一眼能分。</summary>
    public static int ProcessId { get; } = Environment.ProcessId;

    /// <summary>
    /// 写成一行可直接贴进日志的形态。
    ///
    /// 用 `HH:mm:ss.fff` 而不是 ISO：这条只在故障排查时被人眼读，
    /// 而 `2026-12-03 17:41:02.118` 比 `2026-12-03T17:41:02.118+08:00` 好读。
    /// 重启判定只需要「哪个更晚」，不需要时区。
    /// </summary>
    public static string DescribeStartedAt()
        => $"{StartedAt.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture)} (pid {ProcessId})";
}
