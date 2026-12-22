using System.Text;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-607 端到端复验：走**产品真实的** <see cref="TerminalManager"/> 起一个 agent tab，
/// 断言它画**行内预测**的那套 SGR 一个都没出现。
/// </summary>
/// <remarks>
/// <para>
/// 与 <c>.wishful-claw/notes/t607-prediction-probe.mjs</c> 的分工：那个探针验原理
/// （Node 侧 pty 探针起，做 A/B 对照；该探针已随 T-632 删除）；这里验**产品自己的代码路径**——
/// <c>TerminalManager.Create</c> → <c>PtyBackend.Start</c> → <c>PtyLaunchArgs</c>。
/// </para>
/// <para>
/// ## 判据为什么是 SGR，而不是「输出里有没有上一条命令」
/// </para>
/// <para>
/// 一开始我判的是「输出里含不含 tab A 敲的那条命令」。**那是错的**，而且错得很隐蔽：
/// 预测是按**前缀**匹配的，B 敲 `Write-Output "B…"` 时，它给的是**匹配到的历史条目**
/// （可能是三天前某条 `Write-Output …`），未必是 A 那条。于是「不含 A 的命令」在
/// 未修复时也成立 —— 断言永远绿，改坏了也不报（实测过，两次）。
/// </para>
/// <para>
/// 改成看**画预测用的那套 SGR**：`\u001b[97m`（high-intensity white）+ `\u001b[2m`（dim）
/// + `\u001b[3m`（italic）。实测对照（<c>--t607-diag</c>）：
/// 同一个会话、同一条命令，`owner=user` 三个全有，`owner=agent` 三个全无。
/// 这组标记是「预测画没画」的直接证据，与历史里恰好是哪一条无关。
/// </para>
/// <para>
/// 只在本机支持 ConPTY 时跑；不支持时明确打印 SKIP，不假装通过。
/// </para>
/// </remarks>
internal static partial class Program
{
    private static void AssertAgentTabDoesNotCarryThePreviousCommand()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — T-607 inline prediction not exercised.");
            return;
        }

        var history = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "Microsoft", "Windows", "PowerShell", "PSReadLine", "ConsoleHost_history.txt");

        // canary 与下面敲的命令**必须共享前缀** —— 预测按前缀匹配，前缀对不上就不给提示，
        // 那样测的就不是「预测关没关」，而是「前缀巧不巧」。
        var canary = "Write-Output \"CANARY-T607\"";
        byte[]? backup = File.Exists(history) ? File.ReadAllBytes(history) : null;

        var manager = new TerminalManager();
        var sink = new RecordingContext();
        string? id = null;

        try
        {
            var existing = backup is null ? string.Empty : Encoding.UTF8.GetString(backup);
            Directory.CreateDirectory(Path.GetDirectoryName(history)!);
            File.WriteAllText(history, existing.TrimEnd() + "\r\n" + canary + "\r\n", Encoding.UTF8);

            var session = manager.Create(
                new PtySessionSpec(
                    Shell: "pwsh.exe",
                    Cwd: Path.GetTempPath(),
                    Cols: 120,
                    Rows: 30,
                    Title: "t607-prediction",
                    Owner: TerminalOwners.Agent),
                sink,
                out var error) ?? throw new InvalidOperationException($"tab could not start: {error}");
            id = session.Id;

            // 等提示符真正渲染完（`Create` 只等到首字节，那时 PSReadLine 还没画预测）。
            Thread.Sleep(1200);
            manager.WriteAsync(id, "Write-Output \"T607-FRESH\"\r").AsTask()
                .Wait(TimeSpan.FromSeconds(10));
            Assert("the agent tab produced its output", sink.WaitForOutput("T607-FRESH", TimeSpan.FromSeconds(20)));
            Thread.Sleep(800);

            var raw = string.Concat(
                sink.Events
                    .Where(e => e.Name == "terminal:output" && e.SessionId == id)
                    .Select(e => e.Data));

            Assert("the agent tab's output is not empty", raw.Length > 0);

            // 三条各自独立断言 —— 只查一条的话，「只画了半截」也会放过去。
            Assert(
                "no high-intensity white (prediction body) in an agent tab",
                !raw.Contains("\u001b[97m", StringComparison.Ordinal));
            Assert(
                "no dim (prediction body) in an agent tab",
                !raw.Contains("\u001b[2m", StringComparison.Ordinal));
            Assert(
                "no italic (prediction body) in an agent tab",
                !raw.Contains("\u001b[3m", StringComparison.Ordinal));

            // 顺带钉住「命令本身照常跑」—— 不能为了关预测把 shell 弄成非交互，
            // 那样 tab 建好就是个死的，比夹带一条命令严重得多。
            Assert(
                "the command still runs and its output arrives",
                raw.Contains("T607-FRESH", StringComparison.Ordinal));
        }
        finally
        {
            if (id is not null) manager.KillAsync(id).GetAwaiter().GetResult();
            manager.DisposeAsync().AsTask().GetAwaiter().GetResult();

            // 历史无条件还原 —— 这是在动用户的真实文件。
            if (backup is not null) File.WriteAllBytes(history, backup);
        }
    }
}
