// T-046：单会话内联图片预算。
//
// ## 问题
//
// `SessionConversation._wireConversation` 只增不减。截图 / Read 图片产出的 image block
// 里挂着整张图的 base64（真实截图 23~42 万字符一张），只有**上下文压缩**才会把它们换成
// 占位文本。两次压缩之间可以无限制地累加 —— 一个连续截 50 次图的会话，光是 wire 里的
// base64 就能到几百 MB，而且这些是 UTF-16 字符串，落在 LOH 上。
//
// 压缩的触发条件是「上游返回的 usage 超阈值」，所以它在**请求已经很大之后**才发生，
// 且每次都从最近一轮往回留尾巴。这是对的，但它不覆盖「还没超阈值就先把内存吃满」这一段。
//
// ## 做法
//
// 给 wire 里的**内联 base64** 记一个总量，超过预算就从**最老的**开始占位，
// 复用压缩那套 `ContextCompression.PlaceholdWireMessageImages`（同一个占位文案、
// 同样保留 tool_result 的文本块，所以路径提示还在，模型可以重新 Read 那张图）。
//
// 三条硬约束：
//
// 1. **最近两条带图消息永远不动**。模型刚截的图必须还在，否则「看一眼再点」这类操作
//    会退化成瞎猜。占位只发生在历史区。
// 2. **只动 image 块，不动结构**。工具配对（tool_use / tool_result）一个都不能少，
//    否则上游直接 HTTP 400。
// 3. **计量零分配**。用 `JsonElement.ValueSpan.Length` 读原始文本长度，不调
//    `GetString()` —— 那会给每张图再产一份 1 MB 的 string，把「省内存」的活干成反面。
//    base64 里没有任何需要转义的字符，所以「原始文本长度 - 2 个引号」就是精确值。
using System.Text.Json;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

internal static class InlineImageBudget
{
    /// <summary>
    /// 单会话 wire 里允许保留的内联 base64 总量（字符数，UTF-16 计）。
    ///
    /// 8M 字符 ≈ 6 MB 二进制 ≈ 8 张满屏截图。取这个量级的原因：一次「截图 → 看 → 点击」
    /// 的循环最多用到最近两三张；再往前的图模型已经用过结论，重新占位不影响决策，
    /// 但继续留着就是纯占内存。压缩阈值（真实 token）远在这之上，所以两者不抢触发权。
    /// </summary>
    internal const long BudgetChars = 8L * 1024 * 1024;

    /// <summary>保留最近这几条 wire 消息里的内联图片（见约束 1）。</summary>
    internal const int KeepRecentWires = 2;

    /// <summary>
    /// T-627：图像只活一轮。
    ///
    /// 上一轮读过的图（不管用户贴的还是 agent 自己 Read 出来的）在新一轮开始时一律占位，
    /// 只留**最后一条 user 消息**里的图 —— 那是用户这一轮刚贴的，当轮必须看得见。
    /// 下一轮开始时它也就成了历史，同样清掉；路径仍在占位文本里，模型需要就重新 Read。
    ///
    /// 为什么不用预算阈值判：3M 的请求账和 8M 的内存账口径不同（T-627 §2.8），
    /// 一张 150K 字符的截图就足以把请求账顶满，而阈值只在「已经撞线」时才动手。
    /// 按轮清账与预算无关，开局就是干净的。
    ///
    /// 查不到 user 消息（结构异常）时一条都不动：宁可多带一张图，也不能把模型
    /// 正在用的图抽走。
    /// </summary>
    internal static void PlaceholdHistoryImages(List<JsonElement> wire)
    {
        if (wire.Count == 0) return;

        var keepFrom = -1;
        for (var i = wire.Count - 1; i >= 0; i--)
        {
            if (JsonHelpers.GetString(wire[i], "role") == "user")
            {
                keepFrom = i;
                break;
            }
        }

        // `<= 0`：没有 user 消息，或它就在开头（前面没历史可清）。
        if (keepFrom <= 0) return;

        for (var i = 0; i < keepFrom; i++)
        {
            if (Chars(wire[i]) == 0) continue;

            var placed = ContextCompression.PlaceholdWireMessageImages(wire[i], includeTopLevelImages: true);
            if (placed.Equals(wire[i])) continue;   // 没图可占（只有非 base64 图）

            wire[i] = placed;
        }
    }

    /// <summary>
    /// 就地裁剪 <paramref name="wire"/>，返回裁剪后的内联 base64 总量。
    ///
    /// 先整体计量再决定要不要动 —— 绝大多数轮次都是「没超预算」，代价只是把每条消息的
    /// 图片块过一遍 `ValueSpan`（无分配）。
    /// </summary>
    internal static long Trim(List<JsonElement> wire, long budget = BudgetChars, int keepRecent = KeepRecentWires)
    {
        if (wire.Count == 0) return 0;

        var used = Measure(wire);
        if (used <= budget) return used;

        // 历史区 = 除了末尾 keepRecent 条之外的全部。`<= 0` 时不裁 ——
        // 会话刚开始就已经超预算（一张 4K 巨图），此时任何一条都不该动。
        var lastTrimmable = wire.Count - keepRecent;
        for (var i = 0; i < lastTrimmable && used > budget; i++)
        {
            var before = Chars(wire[i]);
            if (before == 0) continue;

            var placed = ContextCompression.PlaceholdWireMessageImages(wire[i]);
            // `JsonElement` 是 **struct**，`ReferenceEquals` 会装箱两次且永远返回 false
            //（第一版就这么写的，被 CA2013 拦下）。`Equals` 比的是底层文档 + 位置，
            // 正是「同一条消息的同一个位置」这个语义。
            if (placed.Equals(wire[i])) continue;   // 没图可占（只有非 base64 图）

            wire[i] = placed;
            // 占位块自己也带一点文字，不能直接减到 0，否则会小看剩余量。
            used -= before - Chars(placed);
        }

        return used;
    }

    /// <summary>整条 wire 列表的内联 base64 字符总量。</summary>
    internal static long Measure(List<JsonElement> wire)
    {
        long total = 0;
        foreach (var message in wire) total += Chars(message);
        return total;
    }

    /// <summary>单条 wire 消息里的内联 base64 字符总量。</summary>
    internal static long Chars(JsonElement wireMessage)
    {
        if (wireMessage.ValueKind != JsonValueKind.Object) return 0;
        if (!wireMessage.TryGetProperty("content", out var content) ||
            content.ValueKind != JsonValueKind.Array)
        {
            return 0;
        }

        long total = 0;
        foreach (var block in content.EnumerateArray()) total += BlockChars(block, 0);
        return total;
    }

    /// <summary>
    /// 递归进 `tool_result.content` —— 截图结果是**嵌在工具结果里**的，
    /// 只看顶层 `content` 会一个字节都数不到（S-275 那条的同一个坑）。
    /// </summary>
    private static long BlockChars(JsonElement block, int depth)
    {
        // 真实结构最深两层（content → tool_result.content）。给一层余量就够，
        // 再深说明结构变了，宁可数不到也不能死循环。
        if (depth > 2 || block.ValueKind != JsonValueKind.Object) return 0;

        var type = JsonHelpers.GetString(block, "type");
        if (type == "image") return Base64Chars(block);

        if (type == "tool_result" &&
            block.TryGetProperty("content", out var inner) &&
            inner.ValueKind == JsonValueKind.Array)
        {
            long total = 0;
            foreach (var nested in inner.EnumerateArray()) total += BlockChars(nested, depth + 1);
            return total;
        }

        return 0;
    }

    private static long Base64Chars(JsonElement imageBlock)
    {
        if (!imageBlock.TryGetProperty("source", out var source) ||
            source.ValueKind != JsonValueKind.Object ||
            JsonHelpers.GetString(source, "type") != "base64")
        {
            return 0;
        }

        if (!source.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.String)
        {
            return 0;
        }

        // 零分配计量。`JsonElement` **没有** `ValueSpan`（那是 `Utf8JsonReader` 的），
        // 而 `GetString()` 会为每个 data 值造一份 1 MB 级 UTF-16 字符串 —— 正是要省的东西。
        // `JsonMarshal.GetRawUtf8Value` 给的是原始 UTF-8 字节切片：base64 全是 ASCII 且无转义，
        // 字节数就等于字符数，一个字符串都不用建。
        try
        {
            // ⚠️ `GetRawUtf8Value` 给的是**带两头引号**的原始切片（实测 4000 字符的 data
            // 返回 4002），所以减 2。base64 全是 ASCII 且无转义，字节数即字符数。
            var raw = System.Runtime.InteropServices.JsonMarshal.GetRawUtf8Value(data).Length;
            return raw >= 2 ? raw - 2 : 0;
        }
        catch (Exception)
        {
            // 拿不到原始值不是致命错误：宁可这条不算（少算会把预算放宽一点点），
            // 也不能让「数内存」这件事把正常对话打挂。
            return 0;
        }
    }
}
