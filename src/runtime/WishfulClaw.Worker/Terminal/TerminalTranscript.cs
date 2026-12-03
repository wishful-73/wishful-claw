namespace WishfulClaw.Worker.Terminal;

using System.Text;

/// <summary>
/// 「这一段输出，是不是因为**我们**写了点什么才出现的」—— 终端输出区间的切分（T-573）。
/// </summary>
/// <remarks>
/// <para>
/// **本类不剥任何东西，也不猜任何形态。** 老大 2026-12-03 15:29 的原话是：
/// 「不需要清洗数据 也不需要剥离这些」。所以这里的动作不是「删掉像噪音的行」，
/// 而是**按位置认出我们自己制造的那一段，把它的两端标出来**。
/// </para>
/// <para>
/// 为什么不能继续用「剥」那条路（T-571 的 <c>TerminalScaffoldRegistry.Strip</c> 及它的前身）：
/// 剥的判据是形态 —— 这一行长什么样。形态这条路已经付过五次代价
/// （T-340 / T-346 / T-365 / T-570 第五节 / T-570 缺陷 3），
/// 而且**每来一种新情况就要加一条规则**。本单要终结的就是这个加法。
/// </para>
/// <para>
/// **本类的判据是位置**：我们写下去的那一串字符（<c>written</c>）和它带的锚点
/// （<c>__WC_DONE_&lt;token&gt;__</c>）是**确定的字符串**，不是猜出来的形态。
/// 它们在输出流里出现的位置，就是区间的两端：
/// </para>
/// <code>
/// 见证点                 回显结尾          锚点行
///   ↓                      ↓                ↓
///   … Write-Output "…" &lt;CR&gt;&lt;LF&gt; ECHO-1 &lt;CR&gt;&lt;LF&gt; __WC_DONE_…__ &lt;CR&gt;&lt;LF&gt; PS …&gt;
///   └──── 回声区（排除）─────┘└─真实输出（保留）─┘└─锚点区（排除）─┘└─区间外（原样）─┘
/// </code>
/// <para>
/// **区间外一个字节都不动。** 提示符、用户自己的命令、程序吐的 ANSI（比如 <c>\u001B[?25h</c>）
/// 全都不在我们的区间里，所以它们原样进模型上下文 —— 这正是 T-573 要的：
/// agent 看到的是数据，不是被洗过的东西。
/// </para>
/// <para>
/// **本类只切片，不做判定。**「命令跑完了没有」仍由
/// <see cref="TerminalCommandLifecycle.ObserveFinished"/> 用**当前轮** token 判
/// 口径分界见 T-571 的 <c>TerminalScaffoldRegistry</c> 头注释，T-573 刀 3 已将它删除）。
/// </para>
/// <para>
/// **已知边界**：一次写入的回显若被劈在两次 pty read 之间，单个分片里凑不齐见证点，
/// 那个分片看不出区间 —— 这一轮不切。与旧实现同样是「分片边界看不穿」，不是本类引入的退化。
/// </para>
/// </remarks>
internal sealed class TerminalTranscript
{
    /// <summary>
    /// 登记上限。理由：一条会话的缓冲只有 64 KB，256 轮命令的锚点早被环形缓冲挤出去了 ——
    /// 旧锚点还在缓冲里时，登记簿必然还在。
    /// </summary>
    private const int MaxWrites = 256;

    private readonly LinkedList<Write> _order = new();

    /// <summary>写入侧来自请求线程，切片侧也来自请求线程，朴素串行即可。</summary>
    private readonly object _gate = new();

    /// <summary>
    /// 一次写入：我们敲进 shell 的那一整行，以及它带的锚点。
    /// </summary>
    /// <param name="Marker">锚点全文（<c>__WC_DONE_&lt;token&gt;__</c>）。</param>
    /// <param name="Written">**实际写进 shell 的那一整行**（含包装后的锚点，不含末尾回车）。</param>
    private readonly record struct Write(string Marker, string Written);

    /// <summary>一段要排除的区间：这是我们自己造成的，不交给模型。</summary>
    private readonly record struct Zone(int Start, int End);

    /// <summary>
    /// 登记一段我们刚写进 shell 的文本。没包上锚点的命令（多行）不必登记 ——
    /// 那种命令本来就没有可切分的两端。
    /// </summary>
    /// <param name="token">锚点 token。</param>
    /// <param name="written">实际写进 shell 的那一整行。</param>
    internal void Register(string token, string written)
    {
        if (token.Length == 0 || written.Length == 0) return;

        var entry = new Write(
            TerminalCommandLifecycle.SentinelPrefix + token + TerminalCommandLifecycle.SentinelSuffix,
            written.Trim());

        lock (_gate)
        {
            _order.AddLast(entry);
            while (_order.Count > MaxWrites) _order.RemoveFirst();
        }
    }

    internal int Count
    {
        get
        {
            lock (_gate) return _order.Count;
        }
    }

    /// <summary>
    /// 给模型看的那一份：把我们自己的回声区与锚点区摘掉，**其余一字不动**。
    /// </summary>
    /// <remarks>
    /// 返回值是「按位置拼接」的结果，不是「按形态清洗」的结果 ——
    /// 区别在于：任何一行只要不在我们的区间里，哪怕长得多像噪音，都原样保留。
    /// </remarks>
    internal string AgentView(string text)
    {
        if (text.Length == 0) return text;

        Write[] writes;
        lock (_gate)
        {
            if (_order.Count == 0) return text;
            writes = new Write[_order.Count];
            _order.CopyTo(writes, 0);
        }

        // 快路径：一个锚点前缀都没有 → 这段输出跟我们任何一次写入都没关系。
        if (!text.Contains(TerminalCommandLifecycle.SentinelPrefix, StringComparison.Ordinal)) return text;

        var zones = FindZones(text, writes);
        if (zones.Count == 0) return text;

        var output = new StringBuilder(text.Length);
        var cursor = 0;
        foreach (var zone in zones)
        {
            if (zone.Start > cursor) output.Append(text, cursor, zone.Start - cursor);
            if (zone.End > cursor) cursor = zone.End;
        }

        if (cursor < text.Length) output.Append(text, cursor, text.Length - cursor);
        return output.ToString();
    }

    /// <summary>
    /// 找出所有「我们自己造成的」区间，按起点排序、已合并重叠。
    /// </summary>
    /// <remarks>
    /// 每次写入最多贡献两个区间：
    /// <list type="number">
    /// <item><b>回声区</b>：见证点所在**整行** → 该行换行（含换行）。PSReadLine 的 inline prediction
    /// 会把回显用 <c>\r</c> 拆成多段，而**预测段在见证点之前** —— 只从见证点切会把前半截留给模型
    /// （2026-12-03 断言打出来的，不是想出来的）。所以起点要回退到行首；</item>
    /// <item><b>锚点区</b>：锚点独占一行时，从锚点行起点到该行换行结束。</item>
    /// </list>
    /// <para>
    /// **回退到行首会不会误伤**：不会 —— 前挑是「这一整行里含着我们刚写下去的完整一行命令」，
    /// 而用户数据要凑出这个形状，得正好打印出我们那一整行（含锚点）。
    /// 即便如此，本类也只删**那一段**，不猜「像不像回声」。
    /// </para>
    /// </remarks>
    private static List<Zone> FindZones(string text, Write[] writes)
    {
        var zones = new List<Zone>(writes.Length * 2);

        foreach (var write in writes)
        {
            // 见证点：我们写下去的那一行最早出现在哪。
            // 先认整行，认不到再只认锚点（回显被 \r 重绘打散时整行可能凑不齐）。
            var whole = text.IndexOf(write.Written, StringComparison.Ordinal);
            var witness = whole >= 0 ? whole : text.IndexOf(write.Marker, StringComparison.Ordinal);
            if (witness < 0) continue;

            // 锚点独占一行 = 命令真的跑完了。同一 token 可能出现**多次**（回显一次 + 执行输出一次，
            // 或双锚点残留），所以取**最后一个**独占一行的位置：两个锚点之间夹着真实输出，
            // 取第一个会把那段一起切掉（2026-12-03 断言打出来的，T-570 第五节同型）。
            var close = LastIndexOfStandaloneMarker(text, write.Marker, witness);
            var first = FirstIndexOfStandaloneMarker(text, write.Marker, witness);

            // 回声区：见证点所在**整行** → 其后的第一个换行（含）。
            // 无换行说明回声还没写完，这时不能凭空造一个终点 —— 交给下一次 read。
            var lineEnd = text.IndexOf('\n', witness);
            if (lineEnd >= 0 && (close < 0 || lineEnd < close))
            {
                // 认到整行时，回声可能从本行更早处就开始了（inline prediction 画在前面）。
                var start = whole >= 0 ? LineStart(text, witness) : witness;
                zones.Add(new Zone(start, lineEnd + 1));
            }

            // 首尾锚点之间的**其它锚点行**也要清掉（同一信号吐了不止一次）。
            // 注意：只能清锚点那一行本身，不能把两行之间的真实输出一并当成区间 —— 那是丢数据。
            AddMarkerLineZones(text, write.Marker, first, close, zones);

            // 首个锚点行本身也要清（上面的循环从 first 之后开始找）。
            if (first >= 0 && first != close)
            {
                var firstEnd = text.IndexOf('\n', first + write.Marker.Length);
                zones.Add(new Zone(
                    LineStart(text, first),
                    firstEnd >= 0 ? firstEnd + 1 : first + write.Marker.Length));
            }

            // 锚点区：把锚点连它那一行的换行一起去掉，别给模型留一条空行。
            if (close >= 0)
            {
                var markerEnd = close + write.Marker.Length;
                var afterMarker = text.IndexOf('\n', markerEnd);
                zones.Add(new Zone(
                    close,
                    afterMarker >= 0 && afterMarker - markerEnd <= 2 ? afterMarker + 1 : markerEnd));
            }
        }

        return Merge(zones);
    }

    /// <summary>
    /// 把 <paramref name="from"/>..<paramref name="to"/> 之间每一行「独占一行的锚点」各自成区。
    /// </summary>
    /// <remarks>
    /// 只包锚点那一行，不包中间的字节 —— 两个锚点之间可能是真实输出（T-570 第五节）。
    /// 首个与末个由调用方单独处理（末个连换行一起去），这里只补中间那些。
    /// </remarks>
    private static void AddMarkerLineZones(string text, string marker, int from, int to, List<Zone> zones)
    {
        if (from < 0 || to <= from) return;

        var at = from + marker.Length;
        while (at < to)
        {
            var index = text.IndexOf(marker, at, StringComparison.Ordinal);
            if (index < 0 || index >= to) return;
            if (TerminalCommandLifecycle.IsMarkerOnItsOwnLine(text, index, marker.Length))
            {
                var lineStart = LineStart(text, index);
                var lineEnd = text.IndexOf('\n', index + marker.Length);
                zones.Add(new Zone(lineStart, lineEnd >= 0 ? lineEnd + 1 : index + marker.Length));
            }

            at = index + marker.Length;
        }
    }

    /// <summary>这一行的行首（上一个 <c>\n</c> 之后）。已经不在行内时回 0。</summary>
    private static int LineStart(string text, int index)
    {
        var previousBreak = text.LastIndexOf('\n', Math.Max(index - 1, 0));
        return previousBreak < 0 ? 0 : previousBreak + 1;
    }

    /// <summary>找**第一个**「独占一行」的锚点（双锚点场景要单独补清中间那些）。</summary>
    private static int FirstIndexOfStandaloneMarker(string text, string marker, int from)
    {
        var at = from;
        while (true)
        {
            var index = text.IndexOf(marker, at, StringComparison.Ordinal);
            if (index < 0) return -1;
            if (TerminalCommandLifecycle.IsMarkerOnItsOwnLine(text, index, marker.Length)) return index;
            at = index + marker.Length;
        }
    }

    /// <summary>
    /// 找**最后一个**「独占一行」的锚点。判据复用
    /// <see cref="TerminalCommandLifecycle.IsMarkerOnItsOwnLine"/>，不在这里另写一份 ——
    /// 两侧判据一旦各写一份，早晚会漂移。
    /// </summary>
    /// <remarks>
    /// 为什么取最后一个而不是第一个：同一 token 在缓冲里会出现多次（回显里一次、执行输出里一次）。
    /// 取第一个会把两个锚点之间的真实输出一起当成区间内客 —— 那是丢数据，不是清噪音。
    /// </remarks>
    private static int LastIndexOfStandaloneMarker(string text, string marker, int from)
    {
        var found = -1;
        var at = from;
        while (true)
        {
            var index = text.IndexOf(marker, at, StringComparison.Ordinal);
            if (index < 0) return found;
            if (TerminalCommandLifecycle.IsMarkerOnItsOwnLine(text, index, marker.Length)) found = index;
            at = index + marker.Length;
        }
    }

    /// <summary>按起点排序，并把重叠/相邻的区间并成一段（多次写入的区间可能交叉）。</summary>
    private static List<Zone> Merge(List<Zone> zones)
    {
        if (zones.Count <= 1) return zones;

        zones.Sort(static (a, b) => a.Start.CompareTo(b.Start));

        var merged = new List<Zone>(zones.Count);
        var current = zones[0];
        for (var i = 1; i < zones.Count; i++)
        {
            var next = zones[i];
            if (next.Start <= current.End)
            {
                current = new Zone(current.Start, Math.Max(current.End, next.End));
                continue;
            }

            merged.Add(current);
            current = next;
        }

        merged.Add(current);
        return merged;
    }
}
