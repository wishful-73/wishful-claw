using System.Text.Json;
using WishfulClaw.Agent.Tools.ShellTools;

namespace WishfulClaw.ShellSelfGuardRegressionTests;

/// <summary>
/// T-397 判据 1–6 的机器化版本：喂命令给 gate，看放行 / 拒绝。
///
/// <para>
/// 这些用例的价值不在「正则写对了」，在**判据的形状**：只读放行、带终止语义且命中自身才拒。
/// 写这道 gate 的原因是 2026-11-18 22:02 我把用户正在跑的正式包杀了 ——
/// 那一次不是忘了规矩（AGENTS.md:249 早就写着），是规矩不是判据。
/// 所以这里每个「拒绝」都对应一次真实可能的自杀写法，每个「放行」都对应一条
/// 不该被挡的日常命令（挡错了会把 agent 的手脚捆住，那也是 bug）。
/// </para>
/// </summary>
internal static class Program
{
    private static int _checks;

    /// <summary>固定的禁杀集：真实入参每次不同，但判据必须可复现。</summary>
    private static readonly ShellSelfGuard.SelfFacts Facts = new(
        pid: 4242,
        pids: new[] { 4242, 7777 },
        names: new[] { "wishful-work", "wishful-work-worker" },
        exePath: @"C:\tools\WishfulWork\worker\wishful-work-worker.exe");

    public static int Main()
    {
        try
        {
            RefusesStopProcessByName();
            RefusesStopProcessById();
            RefusesPipeFromGetProcess();
            RefusesTaskKillImage();
            RefusesPosixKill();
            AllowsReadOnlyProcessQueries();
            AllowsUnrelatedTargets();
            AllowsRemoteAndNonShellTools();
            AllowsTerminalWithoutACommand();
            RefusalCarriesPidAndPath();
            // T-565：另一道闸（shell 读文件），判据不同、计数不同，单独一组
            _checks += FileReadGuardChecks.Run();

            Console.WriteLine($"Shell self-guard regression checks passed ({_checks} assertions).");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("FAILED: " + ex.Message);
            return 1;
        }
    }

    private static void RefusesStopProcessByName()
    {
        AssertRefused("Stop-Process -Name wishful-work");
        AssertRefused("Stop-Process -Name 'wishful-work-worker' -Force");
        AssertRefused("Get-Process wishful-work-worker | Stop-Process");
        AssertRefused("taskkill /F /IM wishful-work.exe");
        AssertRefused("taskkill /F /IM wishful-work*");
    }

    private static void RefusesStopProcessById()
    {
        AssertRefused("Stop-Process -Id 4242");
        AssertRefused("Stop-Process -Id 999999,4242 -Force");
        AssertRefused("Stop-Process -Id $PID");
        AssertRefused("kill -9 4242");
        AssertRefused("kill 7777");
    }

    private static void RefusesPipeFromGetProcess()
    {
        // Get-Process 无过滤 | Stop-Process = 杀全部，必然包括我自己
        AssertRefused("Get-Process | Stop-Process");
        AssertRefused("Get-Process wishful-work | Select-Object -First 1 | Stop-Process");
        // 命令里出现自身 exe 全路径 + 终止语义，也要认出来
        AssertRefused(@"Stop-Process -InputObject (Get-Process wishful-work)");
    }

    private static void RefusesTaskKillImage()
    {
        AssertRefused("taskkill /F /PID 4242");
        AssertRefused("taskkill /IM wishful-work-worker.exe /F");
    }

    private static void RefusesPosixKill()
    {
        AssertRefused("pkill wishful-work");
        AssertRefused("killall wishful-work-worker");
    }

    private static void AllowsReadOnlyProcessQueries()
    {
        AssertAllowed("Get-Process wishful-work");
        AssertAllowed("Get-Process | Where-Object { $_.Name -like 'wishful*' }");
        AssertAllowed("tasklist | findstr wishful");
        AssertAllowed("Get-CimInstance Win32_Process");
    }

    private static void AllowsUnrelatedTargets()
    {
        AssertAllowed("taskkill /PID 999999 /F");
        AssertAllowed("Stop-Process -Id 999999");
        AssertAllowed("Stop-Process -Name notepad");
        AssertAllowed("kill -9 999999");
        AssertAllowed("git status");
        AssertAllowed("npm run build");
        AssertAllowed("node scripts/check-file-size.mjs");
        AssertAllowed(string.Empty);
        AssertAllowed(null);
    }

    private static void AllowsRemoteAndNonShellTools()
    {
        // 远端命令杀的是远端进程，与本地壳无关
        AssertEqual(
            null,
            ShellSelfGuard.RejectionForToolCall("Bash", Input("Stop-Process -Name wishful-work"), remote: true, Facts),
            "remote command must not be refused");

        // 非 shell 工具上的 command 字段不归这道 gate 管（插件工具也可能有同名参数）
        var terminalLike = Input("Stop-Process -Name wishful-work");
        AssertEqual(
            null,
            ShellSelfGuard.RejectionForToolCall("Read", terminalLike, remote: false, Facts),
            "non-shell tool must not be refused");

        // 本地 shell 工具真的会被拒
        AssertTrue(
            ShellSelfGuard.RejectionForToolCall("Bash", terminalLike, remote: false, Facts) is not null,
            "local Bash must be refused");
        AssertTrue(
            ShellSelfGuard.RejectionForToolCall("Terminal", terminalLike, remote: false, Facts) is not null,
            "local Terminal start must be refused");
        AssertTrue(
            ShellSelfGuard.RejectionForToolCall("PowerShell", terminalLike, remote: false, Facts) is not null,
            "local PowerShell must be refused");
    }

    private static void AllowsTerminalWithoutACommand()
    {
        // Terminal 的 read / stop 没有 command 字段 —— 不能因为「拿不到命令」就把工具挡住
        AssertEqual(
            null,
            ShellSelfGuard.RejectionForToolCall(
                "Terminal",
                Input("{\"action\":\"read\",\"terminalId\":\"term-1\"}"),
                remote: false,
                Facts),
            "Terminal read must be allowed");
    }

    private static void RefusalCarriesPidAndPath()
    {
        var refusal = ShellSelfGuard.Rejection("Stop-Process -Name wishful-work", Facts);
        AssertTrue(refusal is not null, "refusal text expected");
        AssertTrue(refusal!.Contains("4242", StringComparison.Ordinal), "refusal must carry current pid");
        AssertTrue(
            refusal.Contains(Facts.ExePath, StringComparison.Ordinal),
            "refusal must carry the exe path");
        AssertTrue(
            refusal.Contains("Stop-Process -Name wishful-work", StringComparison.Ordinal),
            "refusal must echo the refused command");
    }

    private static JsonElement Input(string command)
    {
        var json = command.StartsWith('{')
            ? command
            : JsonSerializer.Serialize(new Dictionary<string, string> { ["command"] = command });
        using var document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }

    private static void AssertRefused(string command)
    {
        var refusal = ShellSelfGuard.Rejection(command, Facts);
        AssertTrue(refusal is not null, "expected refusal for: " + command);
    }

    private static void AssertAllowed(string? command)
    {
        var refusal = ShellSelfGuard.Rejection(command, Facts);
        AssertEqual(null, refusal, "expected allow for: " + (command ?? "<null>") + " (got: " + refusal + ")");
    }

    private static void AssertTrue(bool condition, string message)
    {
        _checks++;
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }

    private static void AssertEqual<T>(T expected, T actual, string message)
    {
        _checks++;
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
        {
            throw new InvalidOperationException(message);
        }
    }
}
