using WishfulClaw.Agent.Tools.SearchTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-350 回归：Grep 的参数边界不许把「一次都没搜」说成「没有匹配」。
///
/// 三处现状（都读过实现，再实测）：
///
/// 1. `limit: 0` ⇒ 循环第一次就 `results.Count(0) >= 0` 而 break，
///    结果回 **"No matches found."** —— 文件里明明有匹配，报的是「没有」；
/// 2. `context_lines: -1` ⇒ `contextStart = i+1`、`contextEnd = i-1`，循环一次不执行，
///    `Context` 是空串，但匹配本身进了 results ⇒ 输出是一串**空行**；
/// 3. 字符上限 64KB 命中时只 `break` 内层循环，既不给提示、又不停止枚举文件。
///
/// 这一组锁六件事：1/2 按错误回；3 明确说被截断；正常路径不许退化。
/// </summary>
internal static partial class Program
{
    private static Task<ToolResult> RunGrep(Dictionary<string, object> args)
    {
        return new GrepTool().ExecuteAsync(ToJson(args), Context());
    }

    private static void RunGrepBoundsSuite(string root)
    {
        var dir = Path.Combine(root, "t350-grep");
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, "haystack.txt");
        File.WriteAllText(file, "needle one\nother\nneedle two\n");

        // ── 前提：正常搜索确实有两条匹配 ──
        var normal = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = file,
        }).GetAwaiter().GetResult();
        Check(!normal.IsError && normal.Content.Contains("needle one") && normal.Content.Contains("needle two"),
            $"#t350-1 前提：单文件搜索命中两条（实得：{Truncate(normal.Content)}）");

        // ── 判据 2：limit = 0 不许说成「没有匹配」 ──
        var zero = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = file,
            ["limit"] = 0,
        }).GetAwaiter().GetResult();
        Check(zero.IsError,
            $"#t350-2 limit=0 必须报错（现在回：{Truncate(zero.Content)}）");

        // ── 判据 3：limit 负数同理 ──
        var negative = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = file,
            ["limit"] = -3,
        }).GetAwaiter().GetResult();
        Check(negative.IsError, "#t350-3 limit=-3 必须报错");

        // ── 判据 4：context_lines 负数不许把匹配内容变成空行 ──
        var negativeContext = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = file,
            ["context_lines"] = -1,
        }).GetAwaiter().GetResult();
        Check(negativeContext.IsError,
            $"#t350-4 context_lines=-1 必须报错（现在输出空白行：{Truncate(negativeContext.Content)}）");

        // ── 判据 5：64KB 字符上限命中时要说出来 ──
        var big = Path.Combine(dir, "big.txt");
        File.WriteAllText(big, string.Join("\n", Enumerable.Repeat("needle " + new string('x', 190), 500)) + "\n");

        var capped = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = big,
            ["limit"] = 500,
        }).GetAwaiter().GetResult();
        Check(!capped.IsError, "#t350-5 大文件搜索不报错");
        Check(capped.Content.Contains("truncated"),
            $"#t350-6 字符上限截断必须明说（实得尾部：{Tail(capped.Content)}）");

        // ── 判据 7：正常 500 上限的提示不许被上面的改动弄没 ──
        var many = Path.Combine(dir, "many.txt");
        File.WriteAllText(many, string.Join("\n", Enumerable.Repeat("needle", 600)) + "\n");

        var limited = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = many,
        }).GetAwaiter().GetResult();
        Check(limited.Content.Contains("showing first 500"),
            $"#t350-7 500 条上限的提示仍在（实得尾部：{Tail(limited.Content)}）");

        // ── 判据 8：file_pattern 全不匹配的既有提示不退化 ──
        var rejected = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = dir,
            ["file_pattern"] = "*.nothing",
        }).GetAwaiter().GetResult();
        Check(!rejected.IsError && rejected.Content.Contains("file_pattern"),
            $"#t350-8 file_pattern 全不匹配时要解释（实得：{Truncate(rejected.Content)}）");

        // ── Glob 同病：limit 默认 100，超过就 break，一句提示都没有 ──
        var globDir = Path.Combine(root, "t350-glob");
        Directory.CreateDirectory(globDir);
        for (var i = 0; i < 150; i++)
        {
            File.WriteAllText(Path.Combine(globDir, $"f{i:D3}.txt"), "x");
        }

        var globZero = RunGlob(new Dictionary<string, object>
        {
            ["pattern"] = "*.txt",
            ["path"] = globDir,
            ["limit"] = 0,
        }).GetAwaiter().GetResult();
        Check(globZero.IsError,
            $"#t350-9 Glob limit=0 必须报错（现在回：{Truncate(globZero.Content)}）");

        var globCapped = RunGlob(new Dictionary<string, object>
        {
            ["pattern"] = "*.txt",
            ["path"] = globDir,
        }).GetAwaiter().GetResult();
        Check(!globCapped.IsError, "#t350-10 Glob 默认上限搜索不报错");
        Check(globCapped.Content.Contains("truncated") || globCapped.Content.Contains("showing first"),
            $"#t350-11 Glob 截断必须明说（实得尾部：{Tail(globCapped.Content)}）");

        var globFit = RunGlob(new Dictionary<string, object>
        {
            ["pattern"] = "f00*.txt",
            ["path"] = globDir,
        }).GetAwaiter().GetResult();
        Check(!globFit.IsError && !globFit.Content.Contains("truncated"),
            $"#t350-12 Glob 未截断时不许加噪音（实得：{Truncate(globFit.Content)}）");
    }

    private static Task<ToolResult> RunGlob(Dictionary<string, object> args)
    {
        return new GlobTool().ExecuteAsync(ToJson(args), Context());
    }
}
