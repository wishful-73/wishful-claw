using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-351 回归：`LS` 对空目录必须给一句话，不许回空字符串。
///
/// 现状：空目录 ⇒ `entries` 为空 ⇒ `builder` 为空 ⇒ `ToolResult("")`。
/// 模型拿到的是一条**空内容**的成功回执，它无法区分「这个目录是空的」和
/// 「工具什么都没干 / 输出被吞了」—— 和 T-348 的「空文件只剩 revision」同一个病。
///
/// 顺带一处文案：截断时写 `showing first 100 entries`，但实际是**按枚举顺序**截前 100
/// 再排序的，不是字典序前 100。模型据此以为漏掉的是后面那些，去猜顺序 —— 直接说清楚。
/// </summary>
internal static partial class Program
{
    private static Task<ToolResult> RunList(Dictionary<string, object>? args = null)
    {
        return new FileListTool().ExecuteAsync(ToJson(args ?? new Dictionary<string, object>()), Context());
    }

    private static void RunListSuite(string root)
    {
        // ── 判据 1：空目录 ──
        {
            var empty = Path.Combine(root, "t351-empty");
            Directory.CreateDirectory(empty);

            var listed = RunList(new Dictionary<string, object> { ["path"] = empty }).GetAwaiter().GetResult();
            Check(!listed.IsError, "#t351-1 空目录不是错误");
            Check(listed.Content.Trim().Length > 0,
                "#t351-2 空目录必须给一句话，不许回空字符串");
            Check(listed.Content.Contains("empty", StringComparison.OrdinalIgnoreCase),
                $"#t351-3 空目录要说明是空的（实得：{Truncate(listed.Content)}）");
        }

        // ── 判据 4：有内容的目录正常列出 ──
        {
            var dir = Path.Combine(root, "t351-full");
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "a.txt"), "x");
            Directory.CreateDirectory(Path.Combine(dir, "sub"));

            var listed = RunList(new Dictionary<string, object> { ["path"] = dir }).GetAwaiter().GetResult();
            Check(!listed.IsError && listed.Content.Contains("a.txt") && listed.Content.Contains("[DIR]"),
                $"#t351-4 正常目录要列出文件与子目录（实得：{Truncate(listed.Content)}）");
            Check(!listed.Content.Contains("empty", StringComparison.OrdinalIgnoreCase),
                "#t351-5 非空目录不许出现 empty 字样");
        }

        // ── 判据 6：超过 100 条要给提示，且文案不许声称是「字典序前 100」──
        {
            var dir = Path.Combine(root, "t351-many");
            Directory.CreateDirectory(dir);
            for (var i = 0; i < 130; i++)
            {
                File.WriteAllText(Path.Combine(dir, $"z{i:D3}.txt"), "x");
            }

            var listed = RunList(new Dictionary<string, object> { ["path"] = dir }).GetAwaiter().GetResult();
            Check(listed.Content.Contains("100"), "#t351-6 超上限要说明显示了 100 条");
            Check(!listed.Content.Contains("first 100"),
                $"#t351-7 截断文案不许说 first（实际是按枚举顺序截的，见入参说明）：{Tail(listed.Content)}");
        }
    }
}
