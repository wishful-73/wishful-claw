using WishfulClaw.Agent.Tools.SearchTools;
using WishfulClaw.Core.Tools;
using System.Text.Json;

namespace WishfulClaw.GrepPatternRegressionTests;

/// <summary>
/// iter-33 S-88: Grep's <c>file_pattern</c> previously understood only "*.ext" and
/// treated any other value as a literal file name, so patterns such as "*.ts*"
/// silently matched nothing (the agent then concluded "the repo has none of these").
/// These checks pin the matcher semantics and the "pattern rejected every candidate"
/// diagnostic.
/// </summary>
internal static class Program
{
    private static int _passed;

    public static int Main()
    {
        try
        {
            RunMatcherChecks();
            RunRejectionHintChecks();
            RunUnreadableFileChecks();

            Console.WriteLine($"Grep pattern regression checks passed: {_passed}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Grep pattern regression test failed: {ex}");
            return 1;
        }
    }

    private static void RunMatcherChecks()
    {
        // Legacy fast path: "*.ext" must keep working.
        AssertMatch("*.cs", "GrepTool.cs", true);
        AssertMatch("*.cs", "GrepTool.ts", false);
        AssertMatch("*.ts", "use-chat-actions.ts", true);
        AssertMatch("*.TS", "App.ts", true);

        // Exact file name, no wildcard.
        AssertMatch("GrepTool.cs", "GrepTool.cs", true);
        AssertMatch("GrepTool.cs", "OtherGrepTool.cs", false);

        // Catch-all.
        AssertMatch("*", "anything.TXT", true);
        AssertMatch(string.Empty, "anything.TXT", true);

        // S-88 regression: multi-wildcard patterns must not be read as literals.
        AssertMatch("*.ts*", "use-chat-actions.ts", true);
        AssertMatch("*.ts*", "App.tsx", true);
        AssertMatch("*.ts*", "App.js", false);
        AssertMatch("*.c*", "Program.cs", true);
        AssertMatch("*.c*", "config.json", false);
        AssertMatch("*.t?s", "a.tas", true);
        AssertMatch("*.t?s", "a.tt", false);
        AssertMatch("Grep*Tool.cs", "GrepTool.cs", true);
        AssertMatch("Grep*Tool.cs", "GrepXTool.cs", true);
        AssertMatch("Grep*Tool.cs", "Tool.cs", false);
    }

    private static void RunRejectionHintChecks()
    {
        Assert(GrepTool.ShouldReportPatternRejected(5, 5), "all candidates rejected must be reported");
        Assert(!GrepTool.ShouldReportPatternRejected(5, 4), "partial rejection must not be reported");
        Assert(!GrepTool.ShouldReportPatternRejected(0, 0), "empty directory must not be reported");
    }

    /// <summary>
    /// T-643: a file held open by another process (a sub-agent mid-Edit) used to vanish
    /// from the results via an empty catch, and the output stayed a clean
    /// "No matches found." — the model then concludes "this does not exist".
    /// Pin that unreadable files are counted and that an empty result explains itself.
    /// </summary>
    private static void RunUnreadableFileChecks()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"grep-unreadable-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        var locked = Path.Combine(dir, "stuck.txt");
        var readable = Path.Combine(dir, "ok.txt");
        File.WriteAllText(locked, "needle in locked");
        File.WriteAllText(readable, "needle in readable");

        try
        {
            using (new FileStream(locked, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                var result = RunGrep(dir, "needle");
                Assert(!result.IsError, "unreadable file must not turn the whole search into an error");
                Assert(result.Content.Contains("ok.txt"), "matches in readable files must survive");
                Assert(result.Content.Contains("1 file(s) could not be read"), "unreadable file must be counted");
                Assert(result.Content.Contains("busy or locked"), "explanation must say why the file was skipped");
            }

            File.Delete(readable);

            using (new FileStream(locked, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                var result = RunGrep(dir, "needle");
                Assert(!result.Content.Trim().Equals("No matches found.", StringComparison.OrdinalIgnoreCase),
                    "empty result with unreadable files must not be a bare 'No matches found.'");
                Assert(result.Content.Contains("not conclusive"), "empty result must warn that it is not conclusive");
            }
        }
        finally
        {
            try
            {
                Directory.Delete(dir, recursive: true);
            }
            catch
            {
                // best effort
            }
        }
    }

    private static ToolResult RunGrep(string dir, string pattern)
    {
        var json = $"{{\"pattern\":\"{pattern}\",\"path\":{JsonSerializer.Serialize(dir)}}}";
        var input = JsonDocument.Parse(json).RootElement;
        return new GrepTool()
            .ExecuteAsync(input, new ToolExecutionContext(WorkingFolder: dir))
            .GetAwaiter()
            .GetResult();
    }

    private static void AssertMatch(string pattern, string fileName, bool expected)
    {
        var actual = GrepTool.MatchesFileName(fileName, pattern);
        Assert(actual == expected, $"pattern \"{pattern}\" vs file \"{fileName}\": expected {expected}, got {actual}");
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }

        _passed++;
    }
}
