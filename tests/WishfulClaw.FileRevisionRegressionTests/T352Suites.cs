using System.Text;
using WishfulClaw.Agent.Tools.SearchTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-352 回归：Grep 的自限口径必须和工具输出总闸同单位（字节），不能一个按字符一个按字节。
///
/// `GrepTool.MaxResultChars = 64 * 1024` 是**字符**数；`ToolCallProcessor.MaxToolOutputBytes
/// = 32 * 1024` 是**字节**数。中文一格 3 字节 ⇒ 32K 字符的中文匹配 = 96KB 字节：
/// Grep 认为自己「没到 64K，不用截」，然后被上层从中间砍一刀 —— 而那一刀的位置
/// 和 Grep 尾部那句「truncated …」完全不搭，模型以为看到的是一份完整的搜索结果。
///
/// 这一组锁三件事：
/// 1. 中文密集的匹配（字符少、字节多）必须在 Grep 这一层就截断，并说明；
/// 2. 输出字节数必须落在总闸（32KB）以内 —— 不依赖上层兜；
/// 3. 普通 ASCII 搜索不受影响。
/// </summary>
internal static partial class Program
{
    private static void RunGrepByteBudgetSuite(string root)
    {
        var dir = Path.Combine(root, "t352-grep");
        Directory.CreateDirectory(dir);

        // 每行 80 个汉字（240 字节）；400 行 ⇒ 96KB 字节、但只有 32K 字符。
        var cjk = Path.Combine(dir, "cjk.txt");
        File.WriteAllText(cjk, string.Join("\n", Enumerable.Repeat("needle" + new string('中', 80), 400)) + "\n");

        var read = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = cjk,
        }).GetAwaiter().GetResult();

        Check(!read.IsError, "#t352-1 中文密集搜索不报错");

        var bytes = Encoding.UTF8.GetByteCount(read.Content);
        Check(bytes <= 32 * 1024,
            $"#t352-2 输出字节数必须落在总闸 32KB 以内（实得 {bytes} 字节）");
        Check(read.Content.Contains("truncated"),
            $"#t352-3 字节超限必须明说（实得尾部：{Tail(read.Content)}）");

        // ── 判据 4：ASCII 小结果不受影响 ──
        var plain = Path.Combine(dir, "plain.txt");
        File.WriteAllText(plain, "needle one\nneedle two\n");
        var small = RunGrep(new Dictionary<string, object>
        {
            ["pattern"] = "needle",
            ["path"] = plain,
        }).GetAwaiter().GetResult();
        Check(!small.Content.Contains("truncated") && small.Content.Contains("needle two"),
            $"#t352-4 小结果不许被截断（实得：{Truncate(small.Content)}）");
    }
}
