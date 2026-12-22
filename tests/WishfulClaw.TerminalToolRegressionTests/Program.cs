using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Agent.Tools;
using WishfulClaw.Agent.Tools.Providers;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.TerminalToolRegressionTests;

/// <summary>
/// Pins the Terminal tool (iter-34 S-134) at the three seams that would otherwise fail silently.
///
/// The tool itself is three delegates and a schema, so there is nothing clever to test — what matters
/// is that the wiring stays complete, because every one of these failures looks like "the feature just
/// doesn't exist" rather than an error:
///
///   1. Registration — no definition means the model never sees the tool at all, and nothing logs.
///   2. Routing — ToolDispatchRouter reaches the executor by name, so a renamed or missing branch
///      falls through to the registry placeholder, which reports a routing bug instead of doing work.
///   3. Approval — Terminal starts a process on the user's machine, so it must be in the default-mode
///      approval set. A tool missing from that set runs without asking, silently, in the one mode
///      where the user asked to be asked.
///
/// The daemon-vs-visibility split (a channel run can never reach it) is asserted through the declared
/// scopes, since that is where it is actually enforced.
/// </summary>
internal static class Program
{
    private static int _checks;

    public static int Main()
    {
        try
        {
            var definition = AssertDefinitionIsRegistered();
            AssertSchemaTellsTheActionsApart(definition);
            AssertOnlyTheExactNameIsRoutedToTheTerminalExecutor();
            AssertDefaultModeAsksBeforeStartingAProcess();
            AssertStartProjectionKeepsEveryFieldTheHostSends();

            Console.WriteLine($"Terminal tool regression checks passed ({_checks} assertions).");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Terminal tool regression test failed: {ex}");
            return 1;
        }
    }

    private static ToolDefinition AssertDefinitionIsRegistered()
    {
        var registry = new ToolRegistry();
        var provider = new TerminalToolProvider();

        // Same sequence ToolModule uses, so the category tag is exercised the way production sets it.
        registry.PushCategory(provider.Category);
        provider.RegisterTools(registry);
        registry.PopCategory();

        Assert("the provider registers exactly one tool", registry.GetToolNames().Count == 1);
        Assert("that tool is named Terminal", registry.IsRegistered("Terminal"));
        Assert("it is categorised as a shell tool", registry.GetCategory("Terminal") == "shell");

        var definition = registry.GetToolDefinitions().Single(d => d.Name == "Terminal");
        Assert("the definition is not empty", !string.IsNullOrWhiteSpace(definition.Description));
        Assert("it is a core tool", definition.IsCore);
        Assert(
            "a human must be present to run it",
            definition.VisibleScopes is not null
                && definition.VisibleScopes.SequenceEqual(ToolVisibilityScopes.HumanAttended));
        Assert(
            "channels and unattended runs are excluded",
            definition.ExcludedScopes is not null
                && definition.ExcludedScopes.SequenceEqual(ToolVisibilityScopes.NoHumanToAnswer));

        // The description carries the Bash-vs-Terminal boundary; a model that reads only this has to be
        // able to tell them apart, so both names must appear in it.
        Assert("the description names Bash as the one-shot alternative", definition.Description.Contains("Bash", StringComparison.Ordinal));

        // `read` follows the tail instead of re-taking a snapshot. The two are indistinguishable from
        // the JSON shape, so the description is the only place the model can learn which one it got —
        // a description that goes back to promising "the output" would quietly restore the replay that
        // made a second read repeat the first, and nothing else would fail.
        Assert(
            "the description says a read returns only what is new",
            definition.Description.Contains("SINCE THE PREVIOUS READ", StringComparison.Ordinal));

        return definition;
    }

    private static void AssertSchemaTellsTheActionsApart(ToolDefinition definition)
    {
        var schema = definition.InputSchema;
        Assert("the schema is an object", schema.GetProperty("type").GetString() == "object");

        var required = schema.GetProperty("required").EnumerateArray().Select(e => e.GetString()).ToArray();
        Assert("action is the only required argument", required.SequenceEqual(new[] { "action" }));

        var properties = schema.GetProperty("properties");
        var actions = properties.GetProperty("action").GetProperty("enum")
            .EnumerateArray().Select(e => e.GetString()).ToArray();
        // T-569 新增 list / get，T-573 刀 6 对外主名改叫 write（start 仍是别名），
        // T-587 新增 show（把底部面板抬起来给用户看），T-656 新增 watch（一次性结束回执）。
        // 这条断言钉的是「模型能选到的动作」而不是它们的排列顺序 —— 顺序无意义，
        // 写成 SequenceEqual 只会让以后每一个加动作的人都要回来改一次排序。
        Assert(
            "the schema offers write / read / list / get / stop / show / watch, plus start as the legacy alias",
            actions.OrderBy(a => a, StringComparer.Ordinal)
                .SequenceEqual(new[] { "get", "list", "read", "show", "start", "stop", "watch", "write" }));

        // A missing property here is a parameter the executor reads but the model cannot fill in.
        foreach (var name in new[] { "command", "terminalId", "cwd", "shell", "env", "title", "until", "idleMs" })
        {
            Assert($"'{name}' is documented in the schema", properties.TryGetProperty(name, out _));
        }

        var untilValues = properties.GetProperty("until").GetProperty("enum")
            .EnumerateArray().Select(e => e.GetString()).ToArray();
        Assert(
            "watch's until accepts exit / idle",
            untilValues.OrderBy(v => v, StringComparer.Ordinal).SequenceEqual(new[] { "exit", "idle" }));
        Assert(
            "the description tells the model not to poll with read/get while waiting",
            definition.Description.Contains("watch", StringComparison.Ordinal)
                && definition.Description.Contains("Do NOT sleep and poll", StringComparison.Ordinal));
    }

    private static void AssertOnlyTheExactNameIsRoutedToTheTerminalExecutor()
    {
        Assert(
            "ToolDispatchRouter's predicate recognises the registered name",
            AgentRuntimeTerminalExecutor.IsTerminalTool("Terminal"));

        foreach (var name in new[] { "terminal", "Terminalx", "Bash", "Shell", "ShellExec", "BashOutput" })
        {
            Assert($"{name} is not routed to the terminal executor", !AgentRuntimeTerminalExecutor.IsTerminalTool(name));
        }
    }

    private static void AssertDefaultModeAsksBeforeStartingAProcess()
    {
        Assert(
            "default mode pauses before Terminal starts a process",
            ToolCallProcessor.IsDefaultModeApprovalTool("Terminal"));
        Assert(
            "the approval match is exact, not case-insensitive",
            !ToolCallProcessor.IsDefaultModeApprovalTool("terminal"));
    }

    /// <summary>
    /// T-343：`terminal:start` 的字段投影不能丢。
    ///
    /// 这一层已经丢过三次（T-304 的 commandExitCode / commandRunning，T-343 的 reused），
    /// 每次形状一模一样：宿主报上来了、C# 读出来了、最后 `EncodeJsonObject` 里漏了 `Write`。
    /// 这种丢失**不会报错**，只会让模型少一个事实 —— 所以只能拿真机形状的回执钉住。
    ///
    /// T-584（2026-12-04）：`commandRunning` 已退役，回执里不该再有它；
    /// 下面那份 fixture 故意仍然带着，拿它验「宿主人给也透不出去」。
    /// </summary>
    private static void AssertStartProjectionKeepsEveryFieldTheHostSends()
    {
        // 真机形状 A：复用已完成命令的那个终端（T-343 §一 的第二次调用，逐字抄下来）
        var reused = JsonSerializer.SerializeToElement(new Dictionary<string, object?>
        {
            ["success"] = true,
            ["terminalId"] = "term-666258b2-19de-409d-b690-c35a8ae6b0e5",
            ["status"] = "running",
            ["reused"] = true,
            ["tail"] = "wc-reuse-A\n\nPS D:\\claw\\wishful-claw> ",
            ["note"] = "The command had finished in this terminal, so it was typed into the existing shell again.",
            ["commandExitCode"] = 0,
            ["commandRunning"] = false
        });

        using var reusedDoc = JsonDocument.Parse(
            AgentRuntimeTerminalExecutor.ProjectStartResult(reused, "echo wc-reuse-A"));
        var reusedRoot = reusedDoc.RootElement;

        Assert("复用回执里带 reused", reusedRoot.TryGetProperty("reused", out var reusedFlag));
        Assert("reused 真的是 true", reusedFlag.GetBoolean());
        Assert(
            "命令退出码没被抹（T-304 那两个字段）",
            reusedRoot.TryGetProperty("commandExitCode", out var code) && code.GetInt32() == 0);
        Assert(
            "commandRunning 已退役（T-584），宿主人给也不往模型投影",
            !reusedRoot.TryGetProperty("commandRunning", out _));
        Assert("宿主给的 note 原样保留（措辞归宿主）",
            reusedRoot.TryGetProperty("note", out var note)
                && note.GetString()!.Contains("typed into the existing shell", StringComparison.Ordinal));
        Assert("command 回填成模型发的那条",
            reusedRoot.TryGetProperty("command", out var cmd)
                && cmd.GetString() == "echo wc-reuse-A");

        // 真机形状 B：新开一个 pty
        var fresh = JsonSerializer.SerializeToElement(new Dictionary<string, object?>
        {
            ["success"] = true,
            ["terminalId"] = "term-new",
            ["status"] = "running",
            ["reused"] = false,
            ["tail"] = "PS D:\\claw\\wishful-claw> echo hi\n"
        });

        using var freshDoc = JsonDocument.Parse(AgentRuntimeTerminalExecutor.ProjectStartResult(fresh, "echo hi"));
        var freshRoot = freshDoc.RootElement;

        Assert("新开回执里也要有 reused（false 也是事实，不能靠缺省）",
            freshRoot.TryGetProperty("reused", out var freshFlag)
                && freshFlag.ValueKind == JsonValueKind.False);
        Assert("没有 commandExitCode 就不要凭空造一个",
            !freshRoot.TryGetProperty("commandExitCode", out _));
        Assert("没有 note 就不要凭空造一个", !freshRoot.TryGetProperty("note", out _));
    }

    private static void Assert(string message, bool condition)
    {
        _checks++;
        if (!condition)
        {
            throw new InvalidOperationException($"Assertion failed: {message}");
        }
    }
}
