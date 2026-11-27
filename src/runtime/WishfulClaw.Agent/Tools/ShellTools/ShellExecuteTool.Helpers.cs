using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using WishfulClaw.Core.Tools;
using static WishfulClaw.Agent.Tools.ToolHelpers;

namespace WishfulClaw.Agent.Tools.ShellTools;

public sealed partial class ShellExecuteTool
{
    // ── Working directory resolution ──



    /// <summary>
    /// 解析这次命令的工作目录。三条路都要过沙箱：显式 cwd、会话工作目录、以及最后的
    /// UserProfile 兜底 —— 兜底那条尤其要拦，否则沙箱开了还能靠「不带 cwd」跑到用户主目录去。
    ///
    /// T-354：显式 <c>cwd</c> **存在性**这一关原来是 <c>Directory.Exists(cwd)</c> 顺手当过滤条件写的，
    /// 路径打错 / 目录被删时直接跳过这个分支、往下落到会话工作目录甚至用户主目录 ——
    /// 命令跑在了别的地方，回执还报 exitCode=0。这正是 <see cref="PathBoundary"/> 类注释里
    /// 明写不许做的事（「绝不静默回退到工作目录，那样用户会以为跑成功了」）。
    /// 越界那条守住了，不存在这条漏了；现在改成显式失败，把那个路径原样报回去。
    ///
    /// 会话工作目录不存在时仍按老路子兜底（先 UserProfile 再说）：那是用户自己的项目目录，
    /// 盘上没了也得让 agent 有地方落脚去查；差异在于它的值由回执的 cwd 字段直接可见。
    /// </summary>
    private static (string Cwd, string? Error) ResolveCwd(string? cwd, ToolExecutionContext context)
    {
        if (!string.IsNullOrWhiteSpace(cwd))
        {
            if (!Directory.Exists(cwd))
            {
                return (string.Empty,
                    $"Bash: working directory does not exist: {cwd}. " +
                    "The command was not run — fix the path, or omit 'cwd' to use the session working folder.");
            }

            var explicitCwd = Path.GetFullPath(cwd);
            EnsureInsideSandbox(explicitCwd, context);
            return (explicitCwd, null);
        }

        if (!string.IsNullOrWhiteSpace(context.WorkingFolder) && Directory.Exists(context.WorkingFolder))
        {
            var resolved = Path.GetFullPath(context.WorkingFolder);
            EnsureInsideSandbox(resolved, context);
            return (resolved, null);
        }

        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var fallback = Directory.Exists(home) ? home : Environment.CurrentDirectory;
        EnsureInsideSandbox(fallback, context);
        return (fallback, null);
    }



    // ── Stream reading ──



    private static async Task ReadStreamAsync(

        StreamReader reader,

        OutputCollector collector,

        CancellationToken ct,

        Action onFirstChunk)

    {

        var buffer = new char[4096];

        var firstChunkRecorded = false;



        while (!ct.IsCancellationRequested)

        {

            int read;

            try

            {

                read = await reader.ReadAsync(buffer, ct);

            }

            catch (OperationCanceledException)

            {

                break;

            }



            if (read <= 0)

            {

                break;

            }



            if (!firstChunkRecorded)

            {

                firstChunkRecorded = true;

                onFirstChunk();

            }



            collector.Append(buffer, 0, read);

        }

    }



    // ── Process kill ──



    private static void TryKillProcessTree(Process process)

    {

        try

        {

            if (!process.HasExited)

            {

                process.Kill(entireProcessTree: true);

            }

        }

        catch

        {

            // Process may have exited between check and Kill

        }

    }



    // ── Timing helper ──



    private static long ElapsedMs(long startedAt)

    {

        return (long)Math.Round(Stopwatch.GetElapsedTime(startedAt).TotalMilliseconds);

    }

}


