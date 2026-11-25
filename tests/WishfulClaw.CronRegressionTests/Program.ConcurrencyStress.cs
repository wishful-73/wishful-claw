// T-455 取证：并发压测 cron 表读写，看能不能把 ObjectDisposed_Generic 复现出来。
// 复现不了也是结论（记进 T-455.md），不要因为「没复现」就把这个套件删掉 ——
// 它是这条 P3 唯一的自动化防线。
using System.Collections.Concurrent;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.CronRegressionTests;

internal static partial class Program
{
    private const string StressSeedJobId = "cron-stress-seed";

    private static void RunDisposeStressSuite(string dbPath)
    {
        var initialization = DbClient.Initialize(dbPath);
        Assert(initialization.Success, $"stress database initializes: {initialization.Error}");
        AssertMutationSuccess(
            DbCronTools.Create(CreateParameters(dbPath, StressSeedJobId, enabled: true)),
            "stress seed task persists");

        var seconds = ResolveStressSeconds();
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        var failures = new ConcurrentBag<string>();
        long reads = 0;
        long writes = 0;
        var disposed = 0;

        static void RecordFailure(ConcurrentBag<string> bucket, string what, Exception ex)
        {
            bucket.Add($"{what}: {ex.GetType().Name}: {ex.Message}");
        }

        // 读侧：模拟 16 路并发 cron-list（面板 + 调度器都会拉）。
        // 注意 List 成功时 result 是裸数组，失败时才是 {success:false,error} 对象 ——
        // 别照抄写侧的 GetProperty("success")，那会一直走失败分支。
        var readers = Enumerable.Range(0, 16).Select(index => Task.Factory.StartNew(() =>
        {
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    string? error = null;
                    using (var document = JsonDocument.Parse(
                        DbCronTools.List(Parameters(dbPath)).ToJsonBytes(null)))
                    {
                        var result = document.RootElement.GetProperty("result");
                        if (result.ValueKind == JsonValueKind.Array)
                        {
                            Interlocked.Increment(ref reads);
                            continue;
                        }

                        error = result.ValueKind == JsonValueKind.Object &&
                            result.TryGetProperty("error", out var errorElement)
                                ? errorElement.GetString()
                                : $"unexpected result kind {result.ValueKind}";
                    }

                    if (error?.Contains("ObjectDisposed", StringComparison.Ordinal) == true)
                        Interlocked.Increment(ref disposed);
                    failures.Add($"list: {error}");
                }
                catch (Exception ex)
                {
                    if (ex is ObjectDisposedException)
                        Interlocked.Increment(ref disposed);
                    RecordFailure(failures, "list-throw", ex);
                }
            }
        }, TaskCreationOptions.LongRunning)).ToArray();

        // 写侧：4 路并发改同一行的 maxIterations，制造写-读交叉。
        var writers = Enumerable.Range(0, 4).Select(index => Task.Factory.StartNew(() =>
        {
            var iterations = 20 + index;
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    var result = ResultObject(DbCronTools.Update(Parameters(dbPath, writer =>
                    {
                        writer.WriteString("id", StressSeedJobId);
                        writer.WriteStartObject("patch");
                        writer.WriteNumber("maxIterations", iterations);
                        writer.WriteEndObject();
                    })));
                    if (result.TryGetProperty("success", out var success) && success.GetBoolean())
                    {
                        Interlocked.Increment(ref writes);
                    }
                    else
                    {
                        var error = result.TryGetProperty("error", out var errorElement)
                            ? errorElement.GetString()
                            : "unknown";
                        if (error?.Contains("ObjectDisposed", StringComparison.Ordinal) == true)
                            Interlocked.Increment(ref disposed);
                        failures.Add($"update: {error}");
                    }
                }
                catch (Exception ex)
                {
                    if (ex is ObjectDisposedException)
                        Interlocked.Increment(ref disposed);
                    RecordFailure(failures, "update-throw", ex);
                }
            }
        }, TaskCreationOptions.LongRunning)).ToArray();

        Task.WaitAll([.. readers, .. writers]);

        Console.WriteLine(
            $"stress: {seconds}s reads={Interlocked.Read(ref reads)} writes={Interlocked.Read(ref writes)} " +
            $"disposed={disposed} failures={failures.Count}");
        foreach (var failure in failures.Distinct(StringComparer.Ordinal).Take(5))
            Console.WriteLine($"  stress failure: {failure}");

        AssertEqual(0, disposed, "concurrent cron read/write never hits ObjectDisposedException");
        // 允许 busy/WAL 争用造成的偶发失败，但 ObjectDisposed 一次都不许有。
        Assert(failures.Count < 20, $"concurrent cron read/write stays mostly successful ({failures.Count} failures)");
        Assert(Interlocked.Read(ref reads) > 0, "stress actually executed reads");
        Assert(Interlocked.Read(ref writes) > 0, "stress actually executed writes");
    }

    private static int ResolveStressSeconds()
    {
        var raw = Environment.GetEnvironmentVariable("WISHFUL_STRESS_SECONDS");
        return int.TryParse(raw, out var value) && value > 0 ? value : 3;
    }
}
