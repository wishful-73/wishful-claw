namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// T-574：同一会话里标题撞名时，后来的那个加 ` (2)`、` (3)`（老大 2026-12-04 定的方案）。
/// </summary>
/// <remarks>
/// <para>
/// 为什么需要它：dock 上的 tab 只显示标题，两个 tab 标题一样（agent 用两条命令各开一个、
/// 或者两条命令的前 40 字相同），用户和模型都只能靠 `terminalId` 区分，而 dock 不显示 id。
/// </para>
/// <para>
/// **只改标题，不改任何身份**：`id`、复用规则（带 `terminalId` 就写进那一个）、账本里的
/// 其它字段一律不动。所以这条改动最坏的结果只是「标题多两个字符」，不会让哪条命令写错 tab。
/// </para>
/// <para>
/// 纯函数（不读账本、不读时钟）：范围由调用方给定 —— 这一点很要紧，判据才能在没有 pty 的
/// 机器上跑，也才能证明「同名的判定」与「谁在账本里」是两件事。
/// </para>
/// </remarks>
internal static class TerminalTitle
{
    /// <summary>序号上限。撞到 1000 个同名 tab 不是要修的问题，是账本配额（32）先拦住。</summary>
    private const int MaxOrdinal = 1000;

    /// <summary>
    /// 在 <paramref name="taken"/> 里挑一个空位。空标题原样返回（回落由调用方决定，这里不造名字）。
    /// </summary>
    /// <remarks>
    /// 取号规则是 **「最小的空闲序号」**，不是「已用的个数 + 1」：`build`、`build (3)` 并存时，
    /// 新的 `build` 应当落成 `build (2)` 而不是 `build (4)` —— 否则关掉中间那个 tab 之后，
    /// 序号会越跳越大，用户看到一排 `build (7)` 却只有三个 tab。
    /// </remarks>
    public static string ResolveUnique(string baseTitle, IReadOnlyCollection<string> taken)
    {
        var trimmed = baseTitle.Trim();
        if (trimmed.Length == 0) return string.Empty;
        if (!IsTaken(taken, trimmed)) return trimmed;

        for (var ordinal = 2; ordinal < MaxOrdinal; ordinal++)
        {
            var candidate = $"{trimmed} ({ordinal})";
            if (!IsTaken(taken, candidate)) return candidate;
        }

        // 26 个 tab 是账本上限（32）以内的实际天花板，走到这里说明调用方给的范围不合常理。
        // 与其抛异常把「起一个终端」变成失败，不如原样返回 —— 重名只是不好区分，不是错数据。
        return trimmed;
    }

    /// <summary>
    /// 大小写与前后空格都不折叠：dock 上 `Build` 和 `build` 是肉眼可分的两个标题，
    /// 替用户「认出这是同一个」属于猜，不在这条改动的职责里。
    /// </summary>
    private static bool IsTaken(IReadOnlyCollection<string> taken, string candidate)
    {
        foreach (var title in taken)
        {
            if (string.Equals(title, candidate, StringComparison.Ordinal)) return true;
        }

        return false;
    }
}
