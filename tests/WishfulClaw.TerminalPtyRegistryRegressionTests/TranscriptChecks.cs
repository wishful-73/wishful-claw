using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-573 刀 1：<see cref="TerminalTranscript"/> —— 「按位置切区间」必须真的没在猜形态。
///
/// 这一刀**不接任何出口**，所以它唯一的护栏就是这些断言。
/// 要守的是本单最容易走回头路的地方：把区间切分写成「更聪明的 Strip」。
///
/// 三类断言分开打，因为它们的病灶不同：
///
///   1. **该摘的摘掉** —— 回声区、锚点区不能漏给模型；
///   2. **不该动的别动** —— 用户数据里的 ANSI、`\r`、中文、空白，一个字节都不许变
///      （老大 15:29「不需要清洗数据」）；
///   3. **不认形态** —— 长得像锚点但没登记过的串，必须原样保留。
///      这条是「切区间」与「剥数据」的分水岭，也是唯一能防止本单重走五次老路的一条。
///
/// 字节形状取自真机拓印（T-570 头注释里那份）：
/// <code>
/// 回显行: ESC[93mWrite-Output ESC[36m"__WC_DONE_…__"&lt;CR&gt;&lt;LF&gt;
/// 输出行: ESC[mECHO-1&lt;CR&gt;&lt;LF&gt;
/// 锚点行: __WC_DONE_…__&lt;CR&gt;&lt;LF&gt;
/// 提示符: PS D:\claw\wishful-work&gt; ESC[?25h
/// </code>
/// 单独一刀是因为 `Program.cs` 已贴 500 行门禁：这里按「测的是哪一条规则」切，
/// 不按行数切 —— 同一个 partial class，调用点仍在 `Program.Main`。
/// </summary>
internal static partial class Program
{
    private static class TranscriptChecks
    {
        private const string Token = "0123456789abcdef";

        private const string Marker = "__WC_DONE_" + Token + "__";

        private const string Command = "Write-Output \"ECHO-1\"";

        /// <summary>我们真正写进 shell 的那一整行（PS：命令 + 分号 + Write-Output 锚点）。</summary>
        private const string Written = Command + " ; Write-Output \"" + Marker + "\"";

        public static void Run()
        {
            AssertEchoAndMarkerAreRemoved();
            AssertRealOutputIsKeptByteForByte();
            AssertOutsideZonesAreUntouched();
            AssertUnregisteredLookalikeIsKept();
            AssertEscapeSurvivesOnLookalikeLine();
            AssertPredictionRedrawIsOneZone();
            AssertIncompleteEchoIsNotCut();
            AssertOverlappingWritesAreMerged();
            AssertDoubleMarkerInOneBuffer();
            AssertStaleTokenStillCut();
            AssertDiffTrailingSpaceSurvives();
            AssertRealReceiptIsCleaned();
            AssertDataLineEqualToCommandIsKept();
        }

        /// <summary>
        /// 该摘的摘掉：回显行、锚点行、两者尾随的换行都不给模型。
        /// </summary>
        private static void AssertEchoAndMarkerAreRemoved()
        {
            var transcript = NewTranscript();

            // 真机形状。\u001B[93m 是 PSReadLine 给命令着色，\r\n 是 Windows 终端换行。
            var text =
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                "\u001B[mECHO-1\r\n" +
                Marker + "\r\n" +
                "PS D:\\claw\\wishful-work> \u001B[?25h";

            var view = transcript.AgentView(text);

            Assert("T-573 回显行不进模型", !view.Contains("Write-Output", StringComparison.Ordinal));
            Assert("T-573 锚点不进模型", !view.Contains(TerminalCommandLifecycle.SentinelPrefix, StringComparison.Ordinal));
            Assert("T-573 真实输出留着", view.Contains("ECHO-1", StringComparison.Ordinal));
        }

        /// <summary>
        /// 真实输出必须**逐字节**相同 —— 不是「含 ECHO-1 就算过」。
        /// 中文、行尾空格、tab 全都是数据，动一个字节就是数据清洗（T-340 就是这么翻的）。
        /// </summary>
        private static void AssertRealOutputIsKeptByteForByte()
        {
            var transcript = NewTranscript();

            const string Payload = "  中文输出\t带制表符   \r\n第二行 尾部空格   ";
            var text =
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                Payload + "\r\n" +
                Marker + "\r\n" +
                "PS D:\\claw\\wishful-work> ";

            var view = transcript.AgentView(text);

            Assert("T-573 中文/制表符/行尾空格逐字节相同", view.Contains(Payload, StringComparison.Ordinal));
        }

        /// <summary>
        /// 区间外一个字节都不动 —— 这条直接对应老大那句「用户数据里面的东西不用管」。
        ///
        /// 特别是 `\u001B[?25h`：它是 T-573 的**原始触发物**。新方案的处理方式是
        /// 「它本来就在区间外，所以原样过去」，而不是「加一条规则把它删掉」。
        /// 所以这里断言的恰恰是**它还在**。
        /// </summary>
        private static void AssertOutsideZonesAreUntouched()
        {
            var transcript = NewTranscript();

            var text =
                "PS D:\\claw\\wishful-work> 用户自己敲的东西\r\n" +
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                "ECHO-1\r\n" +
                Marker + "\r\n" +
                "PS D:\\claw\\wishful-work> \u001B[?25h";

            var view = transcript.AgentView(text);

            Assert("T-573 区间外的用户行原样保留", view.StartsWith("PS D:\\claw\\wishful-work> 用户自己敲的东西\r\n", StringComparison.Ordinal));
            Assert("T-573 区间外的 ESC[?25h 不被删（它不是噪音，是区间外的真字节）", view.Contains("\u001B[?25h", StringComparison.Ordinal));
        }

        /// <summary>
        /// **分水岭**：长得像锚点、但我们没登记过的串，必须原样保留。
        ///
        /// 这是「按位置切」与「按形态剥」唯一无法互相替代的地方：
        /// 剥只能看形状，于是用户 `echo __WC_DONE_xxx__` 会被误删；
        /// 切区间只认「这个 token 是我发的」，没发过就一个字节都不碰。
        /// </summary>
        private static void AssertUnregisteredLookalikeIsKept()
        {
            var transcript = NewTranscript();

            const string Lookalike = "__WC_DONE_fedcba9876543210__";
            var text =
                "用户执行: echo " + Lookalike + "\r\n" +
                Lookalike + "\r\n" +
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                "真输出\r\n" +
                Marker + "\r\n";

            var view = transcript.AgentView(text);

            Assert(
                "T-573 未登记的锚点同形串原样保留（这是区间切分与剥数据的区别）",
                view.Contains(Lookalike, StringComparison.Ordinal));
            Assert("T-573 我们自己的锚点仍然被摘掉", !view.Contains(Marker, StringComparison.Ordinal));
        }

        /// <summary>
        /// **新旧实现真正有差异的那一处**（2026-12-03 对读代码时的发现，不是猜的）。
        /// </summary>
        /// <remarks>
        /// <para>
        /// 旧 `Strip` 对「行内含锚点前缀」的行走的是：
        /// <c>plain = StripAnsi(content)</c> → 各种形态判断 → `Append(StripInline(plain))`。
        /// 也就是说：**只要一行里出现 `__WC_DONE_` 字样，这行的 ANSI 就没了** ——
        /// 哪怕那串根本不是我们发的。
        /// </para>
        /// <para>
        /// 这正是「靠形态猜」的代价：它分不清「我们的锚点」与「用户打出来的同样字样」，
        /// 于是拿「含前缀」当了判据的入口。区间切分不需要这个入口：
        /// 没登记过的 token 不是区间，那行的每个字节都不在区间内，原样放行。
        /// </para>
        /// <para>
        /// 这条断言在旧实现下**会挂**（ANSI 丢了），所以它能区分两套实现 ——
        /// 而入口上那条「锚点不泄漏」新旧都绿，区分不出接线到底接没接。
        /// </para>
        /// </remarks>
        private static void AssertEscapeSurvivesOnLookalikeLine()
        {
            var transcript = NewTranscript();

            // 用户程序自己吐的彩色输出，行内恰好带一个「像锚点」的串。
            const string Lookalike = "__WC_DONE_fedcba9876543210__";
            var text =
                "\u001B[31m" + Lookalike + "\u001B[0m\r\n" +
                "\u001B[31mCOLOR-KEPT\u001B[0m\r\n";

            var view = transcript.AgentView(text);

            Assert("T-573 未登记 token 所在行的 ANSI 不被剥（旧实现会丢）",
                view.Contains("\u001B[31m" + Lookalike + "\u001B[0m", StringComparison.Ordinal));
            Assert("T-573 普通彩色输出原样保留",
                view.Contains("\u001B[31mCOLOR-KEPT\u001B[0m", StringComparison.Ordinal));
        }

        /// <summary>
        /// PSReadLine 的 inline prediction 会把一条回显用 `\r` 拆成两段（T-571 真机拓印）。
        /// 旧实现要为此加 `IsEchoRemnant` 一条规则；区间切分**不需要**：
        /// 两段都在见证点之后、第一个换行之前，同属一个回声区。
        /// </summary>
        private static void AssertPredictionRedrawIsOneZone()
        {
            var transcript = NewTranscript();

            // 预测段 + \r + 实际段，最后才是换行。
            var text =
                "Write-Output \"ECHO-1\"> " + Written + "\r\n" +
                "ECHO-1\r\n" +
                Marker + "\r\n" +
                "PS D:\\claw\\wishful-work> ";

            var view = transcript.AgentView(text);

            Assert("T-573 预测重绘整段算一个区间", !view.Contains("Write-Output", StringComparison.Ordinal));
            Assert("T-573 预测重绘不影响真实输出", view.Contains("ECHO-1\r\n", StringComparison.Ordinal));
        }

        /// <summary>
        /// 回声还没写完（见证点之后没有换行）时**不能凭空造终点** ——
        /// 剩下的内容可能是还没到的真实输出，切开就永久丢了。
        /// </summary>
        private static void AssertIncompleteEchoIsNotCut()
        {
            var transcript = NewTranscript();

            var text = "\u001B[93m" + Written;

            var view = transcript.AgentView(text);

            Assert("T-573 回声未完成时不切（不凭空造终点）", view.Length == text.Length);
        }

        /// <summary>
        /// 两次写入的区间在缓冲里可能交叉（同一条命令被重敲）。合并时不能出现
        /// 「区间互相覆盖导致拼出重复内容」—— 那会把数据变多，比丢数据更难发现。
        /// </summary>
        private static void AssertOverlappingWritesAreMerged()
        {
            var transcript = new TerminalTranscript();
            const string SecondToken = "aaaabbbbccccdddd";
            var secondMarker = "__WC_DONE_" + SecondToken + "__";

            transcript.Register(Token, Written);
            transcript.Register(SecondToken, "Write-Output \"ECHO-2\" ; Write-Output \"" + secondMarker + "\"");

            // 两段回声紧邻，中间没有真实输出。
            var text =
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                "\u001B[93mWrite-Output \"ECHO-2\" ; Write-Output \"" + secondMarker + "\"\u001B[0m\r\n" +
                "真输出\r\n" +
                Marker + "\r\n" +
                secondMarker + "\r\n";

            var view = transcript.AgentView(text);

            Assert("T-573 相邻区间合并后不重复", view == "真输出\r\n");
        }

        /// <summary>
        /// 同一份缓冲里同一个锚点出现两次（回显一次 + 执行输出一次，T-570 第五节）。
        /// </summary>
        /// <remarks>
        /// 旧实现要为此循环剥到干净；区间切分不用循环 ——
        /// 回显那一个落在回声区内，执行那一个落在锚点区内，**两个位置各管各的**。
        /// </remarks>
        private static void AssertDoubleMarkerInOneBuffer()
        {
            var transcript = NewTranscript();

            var text =
                "\u001B[93m" + Written + "\u001B[0m\r\n" +
                "real-output\r\n" +
                Marker + "\r\n" +
                Marker + "\r\n" +
                "PS> ";

            var view = transcript.AgentView(text);

            Assert("T-573 双锚点都清干净",
                !view.Contains(TerminalCommandLifecycle.SentinelPrefix, StringComparison.Ordinal));
            Assert("T-573 双锚点场景下真实输出还在",
                view.Contains("real-output", StringComparison.Ordinal));
        }

        /// <summary>
        /// 复用过的 tab 里还躺着**上一轮**的锚点：它不是当前 token，但登记簿里有。
        /// </summary>
        /// <remarks>
        /// 这是 T-570 真机踩过的分界：判定只认本轮（否则历史锚点会把新命令误判成已结束），
        /// 而清走要认所有轮（否则历史锚点永远剥不掉）。本类也必须两边都认：
        /// 登记簿里有的 token 才能成区间。
        /// </remarks>
        private static void AssertStaleTokenStillCut()
        {
            var transcript = new TerminalTranscript();
            const string OldToken = "1111222233334444";
            var oldMarker = "__WC_DONE_" + OldToken + "__";
            var oldWritten = "Write-Output \"OLD\" ; Write-Output \"" + oldMarker + "\"";

            transcript.Register(OldToken, oldWritten);
            transcript.Register(Token, Written);

            var text =
                "T570-RACE-end\r\n" + oldMarker + "\r\n" +
                "T570-RACE-start\r\n" + Marker + "\r\n" +
                "PS> ";

            var view = transcript.AgentView(text);

            Assert("T-573 历史 token 的锚点也清",
                !view.Contains(TerminalCommandLifecycle.SentinelPrefix, StringComparison.Ordinal));
            Assert("T-573 历史 token 场景下两句真实输出都在",
                view.Contains("T570-RACE-end", StringComparison.Ordinal) &&
                view.Contains("T570-RACE-start", StringComparison.Ordinal));
        }

        /// <summary>
        /// 行尾空白是用户数据（T-340 当年就把 `git diff` 的行尾空格削掉了）。
        /// </summary>
        private static void AssertDiffTrailingSpaceSurvives()
        {
            var transcript = NewTranscript();

            var text =
                "diff --git a/x b/x   \r\n" +
                Marker + "\r\n";

            var view = transcript.AgentView(text);

            Assert("T-573 用户输出的行尾空白不被削（T-340 不得重演）",
                view.Contains("b/x   \r\n", StringComparison.Ordinal));
        }

        /// <summary>
        /// 真机拍下的回执（2026-12-03 15:15，dev 里跑出来的原文）—— 旧断言换到新实现上。
        /// </summary>
        /// <remarks>
        /// 原文里那条回显被 `<c>&gt;</c>` 和 `\r` 重绘拼过，所以不能要求整行等值 ——
        /// 区间切分只看「这一行的行首到行尾」，拼成什么样都能吃。
        /// </remarks>
        private static void AssertRealReceiptIsCleaned()
        {
            var transcript = NewTranscript();

            // 真机原文（锚点仍在的状态）。
            var text =
                Command + " ; Write-Output \"" + Marker + "\">&gt;" + Command + " ; Write-Output \"" + Marker + "\"\r\n" +
                "T571-A\r\n" +
                "PS D:\\claw\\wishful-work> ";

            var view = transcript.AgentView(text);

            Assert("T-573 真机回显残骸整行被丢掉（T-571 15:15 的用例）",
                !view.Contains("Write-Output", StringComparison.Ordinal));
            Assert("T-573 真机场景下命令输出 T571-A 还在",
                view.Contains("T571-A", StringComparison.Ordinal));
            Assert("T-573 真机场景下提示符还在",
                view.Contains("PS D:\\claw\\wishful-work>", StringComparison.Ordinal));
        }

        /// <summary>
        /// 反向：用户把命令当数据打出来（无锚点）→ 一个字不许动。
        /// </summary>
        private static void AssertDataLineEqualToCommandIsKept()
        {
            var transcript = NewTranscript();

            var text = Command + "\r\n";

            Assert("T-573 没有锚点时，含命令原文的真实输出不被删",
                transcript.AgentView(text) == text);
        }

        private static TerminalTranscript NewTranscript()
        {
            var transcript = new TerminalTranscript();
            transcript.Register(Token, Written);
            return transcript;
        }
    }
}
