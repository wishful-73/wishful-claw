using System;
using System.Text.Json;
using WishfulClaw.Agent.Tools.ShellTools;

namespace WishfulClaw.ShellSelfGuardRegressionTests;

/// <summary>
/// T-565 判据 1–3 的机器化版本（需求 §四）。
///
/// <para>
/// 这条闸的难点不是「认出 Get-Content」，是**零误伤**：一旦把 `git log | Select-String`
/// 或 `npm run …` 也挡了，agent 的手脚就被捆住，那种 bug 比原来的问题更贵。
/// 所以这里的「放行」用例和「拒绝」用例一样重要，两边都得有。
/// </para>
/// </summary>
internal static class FileReadGuardChecks
{
    private static int _checks;

    public static int Run()
    {
        ShellFileReadGuard.ResetForTests();

        FirstReadIsAllowedThenRefused();
        CountersArePerRun();
        SearchAndListVerbs();
        NormalCommandsAreNeverBlocked();
        RemoteAndNonShellToolsAreAllowed();

        return _checks;
    }

    private static void FirstReadIsAllowedThenRefused()
    {
        const string run = "run-read";

        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("Get-Content plan.md"), false, run),
            "first Get-Content must be allowed");
        var refusal = ShellFileReadGuard.RejectionForToolCall("Bash", Input("Get-Content plan.md"), false, run);
        AssertTrue(refusal is not null, "second Get-Content on the same target must be refused");

        // 判据 4：拒绝文案必须带可直接粘的正确调用
        AssertTrue(refusal!.Contains("Read(file_path=\"plan.md\")", StringComparison.Ordinal),
            "refusal must carry a copy-pasteable Read call");
        AssertTrue(refusal.Contains("Grep(pattern=", StringComparison.Ordinal),
            "refusal must carry a copy-pasteable Grep call");

        // 换目标 => 新的一次机会（模型换个文件读不该被挡住）
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("cat README.md"), false, run),
            "a different target starts a fresh count");

        // `type` 是 cmd 的读文件写法，同样归这道闸管
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("type release.md"), false, run),
            "first `type` must be allowed");
        AssertTrue(
            ShellFileReadGuard.RejectionForToolCall("Bash", Input("type release.md"), false, run) is not null,
            "second `type` must be refused");
    }

    private static void CountersArePerRun()
    {
        const string command = "Select-String -Path src\\shared\\logging.ts -Pattern level";

        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input(command), false, "run-a"),
            "first hit in run-a allowed");
        AssertTrue(ShellFileReadGuard.RejectionForToolCall("Bash", Input(command), false, "run-a") is not null,
            "second hit in run-a refused");

        // 新回合（新 RunId）重新给一次机会 —— 跨回合不清零会把下一轮的正常排障也判成第二次
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input(command), false, "run-b"),
            "a new run resets the count");
    }

    private static void SearchAndListVerbs()
    {
        const string run = "run-search";

        // 递归列 + 过滤：首词是 Get-ChildItem，属于「找文件」
        const string listing = "Get-ChildItem -Recurse -Include *.ts | Select-String level";
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input(listing), false, run),
            "first recursive Get-ChildItem allowed");
        AssertTrue(ShellFileReadGuard.RejectionForToolCall("Bash", Input(listing), false, run) is not null,
            "second recursive Get-ChildItem refused");

        // rg / grep 直接搜文件
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("rg -n \"level\" src"), false, "run-rg"),
            "first rg allowed");
        AssertTrue(
            ShellFileReadGuard.RejectionForToolCall("Bash", Input("rg -n \"level\" src"), false, "run-rg") is not null,
            "second rg refused");

        // 裸的 ls / dir（不带 -Recurse / 通配）只是看目录，不拦
        for (var i = 0; i < 3; i++)
        {
            AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("ls src"), false, "run-ls"),
                "plain directory listing must never be refused");
        }
    }

    private static void NormalCommandsAreNeverBlocked()
    {
        const string run = "run-normal";
        var commands = new[]
        {
            "npm run ci:checks",
            "npm test -- --csharp-only",
            "dotnet build src/runtime/WishfulClaw.sln -c Release",
            "git log --oneline | Select-String fix",
            "git status",
            "Get-Process | Where-Object { $_.Name -like 'wishful*' }",
            "node scripts/check-file-size.mjs",
            "tasklist | findstr wishful"
        };

        foreach (var command in commands)
        {
            for (var round = 0; round < 3; round++)
            {
                AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input(command), false, run),
                    "must never refuse: " + command);
            }
        }
    }

    private static void RemoteAndNonShellToolsAreAllowed()
    {
        // 远端读文件读的是远端磁盘，文件工具走不到那里 —— 不拦
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("Get-Content x.md"), true, "run-remote"),
            "remote command must not be refused");
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Bash", Input("Get-Content x.md"), true, "run-remote"),
            "remote command stays allowed on the second hit");

        // 非 shell 工具上的 command 字段不归它管
        AssertEqual(null, ShellFileReadGuard.RejectionForToolCall("Read", Input("Get-Content x.md"), false, "run-ns"),
            "non-shell tool must not be refused");

        // Terminal 的 read / stop 没有 command 字段
        AssertEqual(
            null,
            ShellFileReadGuard.RejectionForToolCall(
                "Terminal",
                Input("{\"action\":\"read\",\"terminalId\":\"term-1\"}"),
                false,
                "run-ns"),
            "Terminal read must be allowed");
    }

    // ───────────────────────── 断言 ─────────────────────────

    private static JsonElement Input(string command)
    {
        if (command.StartsWith('{'))
        {
            using var raw = JsonDocument.Parse(command);
            return raw.RootElement.Clone();
        }

        using var document = JsonDocument.Parse(JsonSerializer.Serialize(new { command }));
        return document.RootElement.Clone();
    }

    private static void AssertEqual(string? expected, string? actual, string message)
    {
        _checks++;
        if (!string.Equals(expected, actual, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                message + " — expected `" + (expected ?? "null") + "`, got `" + (actual ?? "null") + "`");
        }
    }

    private static void AssertTrue(bool condition, string message)
    {
        _checks++;
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}
