using WishfulClaw.Core.Protocol;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.Worker.Modules;

/// <summary>
/// T-575：`terminalId` 失效时的取证（`TerminalModule` 的 partial 部分）。
/// </summary>
/// <remarks>
/// <para>
/// 2026-12-03 17:41 的现场已经过了：agent 手里的 `term-0c53d431` 突然失效，
/// 同时段 worker 重启过，而日志里只有一句「not found」——分不清是
/// （a）worker 重启清了账本、（b）退出保留期到期被 prune、（c）id 本就不属于本进程。
/// </para>
/// <para>
/// 三条判据一次记全：当前账本里有几个、分别是哪些 id、以及**本进程的启动指纹**。
/// 最后一条是关键：重启后的 worker 启动时刻必然晚于会话建立时刻，对一眼就知道是不是 (a)。
/// </para>
/// <para>
/// 记 Warn 而不是 Error：id 失效本身不是崩溃，报 Error 会把真崩溃淹掉。
/// </para>
/// <para>
/// 单独一个文件不是为了「拆着好看」：`TerminalModule.cs` 已接近 500 行门禁，
/// 而这块与「命令分派」无关，只是出错的旁路。拼字符串的部分在
/// <see cref="TerminalDiagnostics"/>（纯函数，有断言），这里只负责把「当前账本」递过去。
/// </para>
/// </remarks>
internal sealed partial class TerminalModule
{
    private static void LogMissingSession(string where, string id)
    {
        var ids = new List<string>();
        foreach (var session in Manager.Sessions)
        {
            ids.Add(session.IsRunning ? session.Id : $"{session.Id}(exited)");
        }

        WorkerLog.Warn(TerminalDiagnostics.DescribeMissingSession(where, id, ids, WorkerStartup.DescribeStartedAt()));
    }
}
