using WishfulClaw.Agent.Tools.ShellTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-354 回归：<c>Bash</c> 的 <c>cwd</c> 不存在时静默换目录。
///
/// <c>ResolveCwd</c>（ShellExecuteTool.Helpers.cs:25）写的是
/// <c>if (!string.IsNullOrWhiteSpace(cwd) &amp;&amp; Directory.Exists(cwd))</c> ——
/// 路径打错 / 目录被删时**直接跳过这个分支**，往下落到会话工作目录，再落到用户主目录。
///
/// 这正是 <c>PathBoundary</c> 类注释里明写不许做的事：
/// 「越界就显式失败，**绝不静默回退**到工作目录（那样用户会以为跑成功了）」。
/// 越界那条守住了，cwd 不存在这条漏了。
///
/// 后果不是「多一层保护少了」，而是**命令跑在了别的地方**：<c>npm run build</c> 配一个
/// 打错的 cwd，会在会话工作目录里编译，回执说 exitCode=0，模型据此认为目标目录已构建完成。
///
/// 判据只看结果 JSON 里的 <c>cwd</c> 字段（就是解析后的工作目录），不依赖具体 shell。
/// </summary>
internal static partial class Program
{
    private static Task<ToolResult> RunShell(
        Dictionary<string, object> payload, string workingFolder, IReadOnlyList<string>? sandboxRoots = null)
        => new ShellExecuteTool().ExecuteAsync(
            ToJson(payload),
            new ToolExecutionContext(
                WorkingFolder: workingFolder,
                SessionId: "t354",
                SandboxEnabled: sandboxRoots is not null,
                SandboxRoots: sandboxRoots));

    private static void RunShellCwdSuite(string root)
    {
        var dir = Path.Combine(root, "t354-cwd");
        Directory.CreateDirectory(dir);

        // ── ① 明确给的 cwd 不存在：必须报错，不许偷偷换个目录跑 ──
        var missing = Path.Combine(dir, "does-not-exist");
        var ghost = RunShell(
            new() { ["command"] = "echo hi", ["cwd"] = missing },
            workingFolder: dir).GetAwaiter().GetResult();

        Check(ghost.IsError,
            $"#t354-1 cwd 不存在必须报错（实得 IsError={ghost.IsError}，cwd 落到了 {CwdField(ghost.Content)}）");
        Check(ghost.Content.Contains("does-not-exist") || (ghost.Error ?? "").Contains("does-not-exist"),
            $"#t354-2 报错必须点名那个不存在的路径（实得：{Truncate(ghost.Content)}）");
        Check(CwdField(ghost.Content) != dir,
            $"#t354-3 不许静默落到会话工作目录（实得 cwd={CwdField(ghost.Content)}）");

        // ── ② 正常 cwd 仍然照用 ──
        var ok = RunShell(
            new() { ["command"] = "echo hi", ["cwd"] = dir },
            workingFolder: root).GetAwaiter().GetResult();
        Check(!ok.IsError && CwdField(ok.Content) == dir,
            $"#t354-4 存在的 cwd 必须照用（实得 cwd={CwdField(ok.Content)}）");

        // ── ③ 不传 cwd：仍然用会话工作目录（既有行为不许退化） ──
        var implicitCwd = RunShell(
            new() { ["command"] = "echo hi" },
            workingFolder: dir).GetAwaiter().GetResult();
        Check(!implicitCwd.IsError && CwdField(implicitCwd.Content) == dir,
            $"#t354-5 不传 cwd 时用会话工作目录（实得 cwd={CwdField(implicitCwd.Content)}）");

        // ── ④ 存在但越界：沙箱照样拦。注意这里断的是**抛 PathSandboxViolationException**：
        //    ToolDispatchRouter:579 专门 catch 它并原样交给模型，所以「越界」的契约是抛而不是回
        //    ToolResult —— 直接调工具（不经分发层）时看到的就是这个异常。
        var outside = Path.Combine(root, "t354-outside");
        Directory.CreateDirectory(outside);

        string? violation = null;
        try
        {
            RunShell(
                new() { ["command"] = "echo hi", ["cwd"] = outside },
                workingFolder: dir, sandboxRoots: [dir]).GetAwaiter().GetResult();
        }
        catch (WishfulClaw.Agent.Tools.PathSandboxViolationException ex)
        {
            violation = ex.Message;
        }

        var shown = violation ?? "(没抛)";
        Check(violation is not null && violation.Contains("Sandbox"),
            $"#t354-6 越界 cwd 必须抛 PathSandboxViolationException（实得：{Truncate(shown)}）");
    }

    /// <summary>从结果 JSON 里抠 <c>"cwd":"…"</c>；抠不到返回空串。</summary>
    private static string CwdField(string json)
    {
        const string key = "\"cwd\":\"";
        var at = json.IndexOf(key, StringComparison.Ordinal);
        if (at < 0) return string.Empty;
        var start = at + key.Length;
        var end = json.IndexOf('"', start);
        return end < 0 ? string.Empty : json[start..end].Replace("\\\\", "\\");
    }
}
