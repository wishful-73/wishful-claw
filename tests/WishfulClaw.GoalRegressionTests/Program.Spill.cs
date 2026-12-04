using System.Text;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Storage;

namespace WishfulClaw.GoalRegressionTests;

internal static partial class Program
{
    /// <summary>
    /// S-26：工具输出超限时落盘（spill）——内联只留首尾预览 + 取回提示，落盘内容完整可读回，
    /// 且任何失败路径都不改变这次调用的成败。
    /// </summary>
    private static void RunSpillRegressionSuite()
    {
        var call = new AgentRuntimeNativeToolCall(
            "spill-1", "Bash", WorkerJsonHelper.BuildJsonElement(writer =>
            {
                writer.WriteStartObject();
                writer.WriteString("command", "cat big.log");
                writer.WriteEndObject();
            }));

        // 含多字节字符的超大输出，顺带压 UTF-8 边界。
        var bigOutput = new string('a', 8_000) + new string('中', 20_000) + new string('z', 8_000);
        Assert(Encoding.UTF8.GetByteCount(bigOutput) > 32 * 1024,
            "the spill fixture actually exceeds the inline limit");

        var smallOutput = new string('a', 100);
        AssertEqual(smallOutput,
            ToolCallProcessor.ApplyToolOutputLimit(call, smallOutput, "session-spill"),
            "output within the limit is returned unchanged");

        // 没有 sessionId（旧调用点 / 无会话上下文）时退回普通截断，不落盘。
        var withoutSession = ToolCallProcessor.ApplyToolOutputLimit(call, bigOutput);
        Assert(withoutSession.Contains("[truncated ", StringComparison.Ordinal)
               && !withoutSession.Contains("saved to", StringComparison.Ordinal),
            "without a session id the output falls back to plain truncation");

        // 有 sessionId 时落盘：内联带取回提示，不再出现截断提示。
        var spilled = ToolCallProcessor.ApplyToolOutputLimit(call, bigOutput, "session-spill");
        Assert(spilled.Contains("saved to ", StringComparison.Ordinal)
               && spilled.Contains("Read(file_path:", StringComparison.Ordinal),
            "oversized output is spilled and the inline result carries a retrieval hint");
        Assert(!spilled.Contains("[truncated ", StringComparison.Ordinal),
            "spilled output replaces the truncation notice with the spill notice");
        Assert(Encoding.UTF8.GetByteCount(spilled) <= 32 * 1024,
            "the replaced inline content never exceeds the 32KB tool output limit");
        Assert(spilled.StartsWith(new string('a', 64), StringComparison.Ordinal),
            "the head of the original output survives as a preview");
        Assert(spilled.EndsWith(new string('z', 64), StringComparison.Ordinal),
            "the tail of the original output survives as a preview");

        // 落盘内容完整，且路径落在会话私有的 spill 目录下。
        var locator = ExtractSpilledLocator(spilled);
        Assert(File.Exists(locator), "the spilled file exists on disk");
        AssertEqual(bigOutput, File.ReadAllText(locator),
            "the spilled file holds the complete, unmodified output");
        Assert(locator.StartsWith(WishfulClawDataDir.Resolve("spill"), StringComparison.Ordinal),
            "spilled files live under the data dir's spill folder");

        // Read 是取回工具：不落盘，避免 read → spill → read 死循环。
        // T-538 刀 3 之后更进一步：Read 自己按 96 KB 字节预算切窗、整行对齐、给出继续位置，
        // 所以连内联腰斩也不做 —— 原样返回。再吃一次「头 16 KB + 尾 16 KB」等于把它的
        // 预算作废，且中段连一份拷贝都不留（这正是 dev 报的「读一次断一次」）。
        var readCall = new AgentRuntimeNativeToolCall(
            "spill-read", "Read", WorkerJsonHelper.BuildJsonElement(writer =>
            {
                writer.WriteStartObject();
                writer.WriteString("file_path", locator);
                writer.WriteEndObject();
            }));
        var readOutput = ToolCallProcessor.ApplyToolOutputLimit(readCall, bigOutput, "session-spill");
        Assert(!readOutput.Contains("saved to", StringComparison.Ordinal),
            "retrieval tools are never spilled, so Read cannot re-spill its own output");
        Assert(!readOutput.Contains("[truncated ", StringComparison.Ordinal),
            "retrieval tools are exempt from the global truncation gate as well (T-538 blade 3)");
        AssertEqual(bigOutput, readOutput,
            "Read output passes through byte-for-byte: it owns its own byte budget");
    }

    private static string ExtractSpilledLocator(string spillNotice)
    {
        const string marker = "saved to ";
        var start = spillNotice.IndexOf(marker, StringComparison.Ordinal) + marker.Length;
        var end = spillNotice.IndexOf(" — ", start, StringComparison.Ordinal);
        Assert(start >= marker.Length && end > start,
            "the spill notice exposes a locator between the expected markers");
        return spillNotice[start..end];
    }

    /// <summary>
    /// T-101：spill 目录按保留期清理——过老的文件删掉、新文件保留、删空的会话目录回收，
    /// 且只碰 <c>session-*</c> 目录。落盘只写不删是没有上限的，这条守卫防的是「清理逻辑写歪」：
    /// 保留期读错方向就会把活跃会话刚写的取回目标删了，那比不清理更糟。
    /// </summary>
    private static void RunSpillPruneRegressionSuite()
    {
        var root = WishfulClawDataDir.Resolve("spill");
        var dir = Path.Combine(root, "session-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);

        // spill 根目录下不属于会话目录的内容必须原样保留。
        var strayDir = Path.Combine(root, "not-a-session-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(strayDir);
        var strayFile = Path.Combine(strayDir, "keep.txt");
        File.WriteAllText(strayFile, "keep");
        File.SetLastWriteTimeUtc(strayFile, DateTime.UtcNow.AddDays(-100));

        try
        {
            var oldFile = Path.Combine(dir, "old.txt");
            var freshFile = Path.Combine(dir, "fresh.txt");
            File.WriteAllText(oldFile, new string('x', 128));
            File.WriteAllText(freshFile, "fresh");
            File.SetLastWriteTimeUtc(oldFile, DateTime.UtcNow.AddDays(-100));
            File.SetLastWriteTimeUtc(freshFile, DateTime.UtcNow);

            var pruned = SpillMaintenance.Prune(TimeSpan.FromDays(30));
            Assert(!File.Exists(oldFile),
                "a spill file older than the retention window is removed");
            Assert(File.Exists(freshFile),
                "a spill file inside the retention window is kept");
            Assert(pruned.FilesDeleted >= 1 && pruned.BytesFreed >= 128,
                "the prune result reports the deleted file and its bytes");
            Assert(Directory.Exists(dir),
                "a session dir that still holds fresh files is not removed");
            Assert(File.Exists(strayFile),
                "prune never touches entries outside session-* dirs");

            // 会话目录删空后连目录一起回收。
            File.Delete(freshFile);
            var second = SpillMaintenance.Prune(TimeSpan.FromDays(30));
            Assert(!Directory.Exists(dir),
                "a session dir emptied by prune is removed");
            Assert(second.DirectoriesRemoved >= 1,
                "the prune result reports the removed session dir");

            // 保留期写错方向（负数）必须直接抛，而不是当成「全都该删」。
            var threw = false;
            try
            {
                SpillMaintenance.Prune(TimeSpan.FromDays(-1));
            }
            catch (ArgumentOutOfRangeException)
            {
                threw = true;
            }

            Assert(threw, "a negative retention is rejected instead of deleting everything");
        }
        finally
        {
            try
            {
                if (Directory.Exists(dir))
                    Directory.Delete(dir, true);
                if (Directory.Exists(strayDir))
                    Directory.Delete(strayDir, true);
            }
            catch (Exception) { }
        }
    }
}
