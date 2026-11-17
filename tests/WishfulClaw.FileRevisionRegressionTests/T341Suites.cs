using System.Text;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-341 回归：`Edit` 找不到 oldText 时，诊断必须指出**第一个分歧行**。
///
/// 这一组锁的是「报错本身要能教人改对」这件事：
/// 旧实现只拿 oldText 的第一行去比，而多行失配时第一行往往是**对的**
/// （模型从 Read 抄下来，头一行抄对、后面的缩进抄错，是最常见的形态）——
/// 于是「最接近的行」与「你的开头」逐字相同，报错信息量为零：
///
///     Closest line in the file:     indented four
///     Your old_text starts with:     indented four
///
/// 真正的差异在第二行（文件 8 空格 / oldText 6 空格），以前根本没提。
///
/// 边界按单据分组：T-305/T-334 在 `Program.cs` 与 `T334Suites.cs`，T-335 在 `T335Suites.cs`，这里只管 T-341。
/// 判据编号对应 `docs/plans/t3-iter-7/requirements/T-341.md` §四。
/// </summary>
internal static partial class Program
{
    private static void RunMissDiagnosticsSuite(string root)
    {
        // 就是单据 §一 实测的那个文件
        const string seed = "line one\n    indented four\n        indented eight\ntail\n";

        // 判据 1：首行对、第二行缩进少两格 ⇒ 必须指出第二行，且能看出 8 vs 6
        var p1 = NewFile(root, "t341-1.txt", seed);
        var r1 = RunEdit(p1,
            oldString: "    indented four\n      indented eight",
            newString: "x\ny").Result;
        Check(r1.IsError, "#t341-1 缩进不对 ⇒ 仍然报错（不放宽匹配）");
        Check(r1.Content.Contains("the next one does not", StringComparison.Ordinal),
            "#t341-1 点明「首行对了，下一行不对」");
        Check(r1.Content.Contains("file line 3", StringComparison.Ordinal),
            "#t341-1 给出文件里的行号（indented eight 是第 3 行）");
        Check(r1.Content.Contains("your line 2", StringComparison.Ordinal),
            "#t341-1 给出 oldText 里的行号");
        // 空白可视化：文件那行前导 8 个 ·，oldText 那行前导 6 个 ·
        Check(r1.Content.Contains("  file : ········indented eight", StringComparison.Ordinal),
            "#t341-1 文件那行前导 8 个 ·（8 空格可见）");
        Check(r1.Content.Contains("  yours: ······indented eight", StringComparison.Ordinal),
            "#t341-1 oldText 那行前导 6 个 ·（6 空格可见）");
        Check(r1.Content.Contains("the only difference is whitespace", StringComparison.Ordinal),
            "#t341-1 点明「只差空白」，否则模型还会去改文字");
        Check(File.ReadAllText(p1) == seed, "#t341-1 零副作用");

        // 判据 1b：两条一样的行不再并排出现（旧报错的标志）
        Check(!r1.Content.Contains("Your old_text starts with", StringComparison.Ordinal),
            "#t341-1b 有分歧行时，不再输出那条无信息量的「你的开头」");

        // 判据 2：首行就找不到 ⇒ 退回 ClosestLine，不许退化
        var p2 = NewFile(root, "t341-2.txt", seed);
        var r2 = RunEdit(p2, oldString: "indented for\n    indented eight", newString: "x\ny").Result;
        Check(r2.IsError, "#t341-2 首行不存在 ⇒ 报错");
        Check(r2.Content.Contains("Closest line in the file", StringComparison.Ordinal),
            "#t341-2 首行落不到点时应给最接近的行");
        Check(r2.Content.Contains("Your old_text starts with", StringComparison.Ordinal),
            "#t341-2 退回旧口径（这时两条并排是有用的）");

        // 判据 3：抄了行号 ⇒ 仍然说「已经帮你剥过」
        var p3 = NewFile(root, "t341-3.txt", seed);
        var r3 = RunEdit(p3,
            oldString: "     2\t    indented four\n     3\t      indented eightZZZ",
            newString: "x\ny").Result;
        Check(r3.IsError, "#t341-3 抄行号且内容不对 ⇒ 报错");
        Check(r3.Content.Contains("after removing the leading line numbers", StringComparison.Ordinal),
            "#t341-3 说清「剥过行号了」");
        Check(r3.Content.Contains("copy only the text after the tab", StringComparison.Ordinal),
            "#t341-3 这才该提「别带行号和 Tab」");

        // 判据 3b：**没**抄行号就不要再念行号（T-341 第二处：文案跑题）
        Check(!r1.Content.Contains("leading line number", StringComparison.Ordinal),
            "#t341-3b 没抄行号时不许念「行号」那套");

        // 判据 4：匹配行为一字不改 —— 缩进对的情况必须仍然命中
        var p4 = NewFile(root, "t341-4.txt", seed);
        var r4 = RunEdit(p4,
            oldString: "    indented four\n        indented eight",
            newString: "    four\n        eight").Result;
        Check(!r4.IsError, "#t341-4 缩进正确 ⇒ 照常命中（诊断改动不碰匹配）");
        Check(File.ReadAllText(p4) == "line one\n    four\n        eight\ntail\n",
            "#t341-4 只改目标两行");

        // 判据 4b：行尾空格差异曾经是「必错」，T-344 把它改成「能改」。
        //
        // 这条的期望值在 T-344 被**故意翻掉**：以前钉的是「不匹配」，现在钉的是
        // 「能改，而且回执里说清楚是忽略行尾空白才匹配上的」。翻的理由见 `T-344.md` §一：
        // 模型看不见自己少抄了行尾空格，报错里两个字符串人眼也看不出差别 ——
        // 同读错误会无限重试。行尾空白本身不承载语义，放宽它比让模型重抄一百遍强。
        // 但**诊断本身仍要留着**：兜底不唯一时（见 `T344Suites` 判据 4）还得靠它显形。
        var p5 = NewFile(root, "t341-5.txt", "alpha  \nbeta\n");
        var r5 = RunEdit(p5, oldString: "alpha\nbeta", newString: "a\nb").Result;
        Check(!r5.IsError, "#t341-4b 行尾空格不同 ⇒ T-344 起能改（以前必错）");
        Check(r5.Content.Contains("matchedIgnoringTrailingWhitespace", StringComparison.Ordinal),
            "#t341-4b 回执里标出「忽略行尾空白」");

        // 判据 5：oldText 比文件长 ⇒ 明确说「文件先到头了」
        var p6 = NewFile(root, "t341-6.txt", "a\nb\n");
        var r6 = RunEdit(p6, oldString: "a\nb\nc", newString: "x\ny\nz").Result;
        Check(r6.IsError, "#t341-5 越过文件尾 ⇒ 报错");
        Check(r6.Content.Contains("The file ends before your old_text does", StringComparison.Ordinal),
            "#t341-5 报「文件先到头」而不是沉默");
        Check(r6.Content.Contains("your line 3", StringComparison.Ordinal),
            "#t341-5 指出是 oldText 的第 3 行没有对应");

        // 判据 6：中间空行也是块的一部分，错在空行之后也要定位到
        var p7 = NewFile(root, "t341-7.txt", "head\n\nbody\n");
        var r7 = RunEdit(p7, oldString: "head\n\nbodX", newString: "x").Result;
        Check(r7.IsError, "#t341-6 中间空行后的内容不对 ⇒ 报错");
        Check(r7.Content.Contains("your line 3", StringComparison.Ordinal),
            "#t341-6 定位到 oldText 第 3 行（空行计数正确）");

        _ = Encoding.UTF8; // 与同目录其它套件保持相同的 using 形态
        _ = typeof(ToolResult);
    }
}
