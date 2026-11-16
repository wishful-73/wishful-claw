using System.Text;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.FileRevisionRegressionTests;

/// <summary>
/// T-335 回归：`Edit` 把 `Read` 输出里的「行号 + Tab」前缀兜掉。
///
/// 这一组锁的是「模型唯一的文本来源带前缀」这个事实（单据 §2.1）：
/// `Read` 回的是 `     3\t正文`，模型照抄，`old_text` 就带上了行号。
/// 旧实现原样匹配 ⇒ 次次 `not found`，而报错只说「找不到」，模型无从知道是自己的前缀多余。
///
/// 三条边界值得单独钉住：
///   · **只在 oldText 侧剥**，磁盘上真有 `123\t` 的行不许被误剥（判据 5）；
///   · **部分行带前缀不算照抄**，整段不剥、宁可不匹配（判据 4）；
///   · **单行 Tab 不剥**，否则会把「带 Tab 缩进的一行」改到别处的同名行上 ——
///     那是改错地方，比报错严重得多（安全判据 S1）。
///
/// 判据编号对应 `docs/plans/t3-iter-6/requirements/T-335.md` §五。
/// 边界按单据分组：T-305/T-334 在 `Program.cs` 与 `T334Suites.cs`，这里只管 T-335。
/// </summary>
internal static partial class Program
{
    /// <summary>判据 1-9 + 补充安全判据。</summary>
    private static void RunLineNumberPrefixSuite(string root)
    {
        // 磁盘是 CRLF 的 .cs —— 就是 §一 实测的那个形状
        const string seed = "public class A\r\n{\r\n    public int X;\r\n    public int Y;\r\n}\r\n";

        // 判据 1：每行带「行号 + Tab」⇒ 匹配成功，落盘内容正确
        var p1 = NewFileBytes(root, "t335-1.cs", seed);
        var r1 = RunEdit(p1, oldString: "     3\t    public int X;\n     4\t    public int Y;",
            newString: "    public int X = 1;\n    public int Y = 2;").Result;
        Check(!r1.IsError, "#t335-1 照抄「行号 + Tab」⇒ 命中（旧实现次次 not found）");
        Check(File.ReadAllBytes(p1).SequenceEqual(Encoding.UTF8.GetBytes(
                "public class A\r\n{\r\n    public int X = 1;\r\n    public int Y = 2;\r\n}\r\n")),
            "#t335-1 只改目标两行，其余 CRLF 一字节未动");
        Check(r1.Content.Contains("\"strippedLineNumbers\":true", StringComparison.Ordinal),
            "#t335-1 回执点明「我帮你剥了行号」，否则模型下次还犯");

        // 判据 2：剥了行号、忘了剥 Tab ⇒ 也能命中
        var p2 = NewFileBytes(root, "t335-2.cs", seed);
        var r2 = RunEdit(p2, oldString: "\t    public int X;\n\t    public int Y;",
            newString: "    public int X = 1;\n    public int Y = 2;").Result;
        Check(!r2.IsError, "#t335-2 只留行号后的 Tab ⇒ 命中");
        Check(File.ReadAllText(p2).Contains("public int X = 1;", StringComparison.Ordinal), "#t335-2 内容确实改了");

        // 判据 3：正常 oldText ⇒ 行为与现在完全一致，回执不带 strippedLineNumbers
        var p3 = NewFileBytes(root, "t335-3.cs", seed);
        var r3 = RunEdit(p3, oldString: "    public int X;\n    public int Y;",
            newString: "    public int X = 1;\n    public int Y = 2;").Result;
        Check(!r3.IsError, "#t335-3 正常调用仍成功");
        Check(!r3.Content.Contains("strippedLineNumbers", StringComparison.Ordinal),
            "#t335-3 正常调用不留痕迹（零行为变化）");

        // 判据 4：只有部分行带前缀 ⇒ 不剥，报 not found，零副作用
        var p4 = NewFileBytes(root, "t335-4.cs", seed);
        var r4 = RunEdit(p4, oldString: "     3\t    public int X;\n    public int Y;",
            newString: "    public int X = 1;\n    public int Y = 2;").Result;
        Check(r4.IsError, "#t335-4 部分行带前缀 ⇒ 拒绝（不是照抄，不猜）");
        Check(File.ReadAllBytes(p4).SequenceEqual(Encoding.UTF8.GetBytes(seed)), "#t335-4 零副作用");

        // 判据 5：磁盘正文真的以「数字 + Tab」开头，原样匹配仍成功（不被误剥）
        var p5 = NewFile(root, "t335-5.txt", "id\tvalue\n123\talpha\n456\tbeta\n");
        var r5 = RunEdit(p5, oldString: "123\talpha", newString: "123\tALPHA").Result;
        Check(!r5.IsError, "#t335-5 正文像行号也能原样命中");
        Check(!r5.Content.Contains("strippedLineNumbers", StringComparison.Ordinal),
            "#t335-5 「原样就命中了」⇒ 不许标成剥过前缀（剥错会改到别的地方）");
        Check(File.ReadAllText(p5) == "id\tvalue\n123\tALPHA\n456\tbeta\n", "#t335-5 只改了目标行");

        // 判据 6：剥完仍找不到 ⇒ 文案里点明「已自动剥除行号」+「不要带行号和 Tab」
        var p6 = NewFileBytes(root, "t335-6.cs", seed);
        var r6 = RunEdit(p6, oldString: "     3\t    public int ZZZ;\n     4\t    public int YYY;",
            newString: "x\ny").Result;
        Check(r6.IsError, "#t335-6 剥完仍找不到 ⇒ 报错");
        Check(r6.Content.Contains("after removing the leading line numbers", StringComparison.Ordinal),
            "#t335-6 文案说清「已自动剥除行号后仍找不到」");
        Check(r6.Content.Contains("copy only the text after the tab", StringComparison.Ordinal),
            "#t335-6 文案给出「不要带行号和 Tab」");
        Check(r6.Content.Contains("Closest line in the file", StringComparison.Ordinal),
            "#t335-6 给出最接近的一行，让模型自己看差在哪");
        Check(File.ReadAllBytes(p6).SequenceEqual(Encoding.UTF8.GetBytes(seed)), "#t335-6 零副作用");

        // 判据 7：edits[] 路径同样生效（不是只修老三参数路径）
        var p7 = NewFileBytes(root, "t335-7.cs", seed);
        var r7 = RunEdits(p7, ("     3\t    public int X;", "    public int X = 1;")).Result;
        Check(!r7.IsError, "#t335-7 edits[] 路径也剥前缀");
        Check(r7.Content.Contains("\"strippedLineNumbers\":true", StringComparison.Ordinal),
            "#t335-7 edits[] 回执同样点明剥过");
        Check(File.ReadAllText(p7).Contains("public int X = 1;", StringComparison.Ordinal), "#t335-7 内容确实改了");

        // 判据 8：replace_all 配合剥前缀仍能替换全部
        var p8 = NewFileBytes(root, "t335-8.txt", "a\r\n    hit();\r\nb\r\n    hit();\r\n");
        var r8 = RunEdit(p8, oldString: "     2\t    hit();", newString: "    done();", replaceAll: true).Result;
        Check(!r8.IsError, "#t335-8 replace_all + 剥前缀可用");
        Check(File.ReadAllText(p8) == "a\r\n    done();\r\nb\r\n    done();\r\n", "#t335-8 两处都换了");

        // 判据 9：剥前缀不影响行尾等价（T-334 的用例全绿即算，这里单点复核一条）
        var p9 = NewFileBytes(root, "t335-9.cs", seed);
        var r9 = RunEdit(p9, oldString: "     3\t    public int X;", newString: "    public int X = 1;").Result;
        Check(!r9.IsError && File.ReadAllBytes(p9).SequenceEqual(Encoding.UTF8.GetBytes(
                "public class A\r\n{\r\n    public int X = 1;\r\n    public int Y;\r\n}\r\n")),
            "#t335-9 单行（照抄行号）+ CRLF 落盘，邻居行尾一字节未动");

        // ── 补充安全判据（单据 §三 约束 1 的落地验证） ──

        // S1：单行带 Tab 缩进的正常 oldText 不许被剥成别处的同名行
        var s1 = NewFileBytes(root, "t335-s1.cs",
            "class B\r\n{\r\n    void M()\r\n    {\r\n\tif (x)\r\n        if (x)\r\n    }\r\n}\r\n");
        var s1r = RunEdit(s1, oldString: "\tif (x)", newString: "\tif (y)").Result;
        var s1text = File.ReadAllText(s1);
        Check(!s1r.IsError, "#t335-S1 带 Tab 的单行 oldText 可用");
        Check(s1text.Contains("\tif (y)", StringComparison.Ordinal), "#t335-S1 改的正是 Tab 那一行");
        Check(s1text.Contains("        if (x)", StringComparison.Ordinal),
            "#t335-S1 8 空格缩进那一行原样保留（没被剥 Tab 后误命中）");

        // S2：单行「照抄行号」仍要能救 —— 限两行的保守规则不能把常见情形也挡掉
        var s2 = NewFileBytes(root, "t335-s2.cs", seed);
        var s2r = RunEdit(s2, oldString: "     3\t    public int X;", newString: "    public int X = 1;").Result;
        Check(!s2r.IsError, "#t335-S2 单行照抄行号仍可救（判据 1 的单行版）");
    }
}
