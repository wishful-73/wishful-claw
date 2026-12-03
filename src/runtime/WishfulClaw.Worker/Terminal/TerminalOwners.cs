namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 终端会话的归属标记（T-569）。
/// </summary>
/// <remarks>
/// <para>
/// 为什么是字符串而不是 enum：它会原样进 <see cref="TerminalSessionRecord"/> 的 JSON，
/// 而那份 record 是 TS 侧 <c>toSessionRecord</c> 的镜像 —— 字符串比枚举少一层
/// `JsonStringEnumConverter` 的 AOT 配置，也少一个「TS 那边不认识这个值」的分叉点。
/// </para>
/// <para>
/// **不是猜出来的**：两条建会话入口在 handler 层就是两个方法，
/// <c>terminal/start</c> 只有 agent 的 <c>Terminal</c> 工具会打，<c>terminal/create</c> 是渲染层 dock 打的。
/// 所以归属在建会话那一刻就是已知事实，不需要从标题、命令或 sessionId 反推。
/// </para>
/// </remarks>
public static class TerminalOwners
{
    /// <summary>agent 的 `Terminal` 工具开的（`terminal/start`，T-568 之后对外的名字是 `write`）。</summary>
    public const string Agent = "agent";

    /// <summary>用户在底栏面板里新建的 tab（`terminal/create`）。</summary>
    public const string User = "user";

    /// <summary>
    /// 兜底值：既不是 agent 也不是渲染层显式声明 —— 例如更早版本建的会话、或以后新增的第三种入口。
    /// 刻意不用 `user` 冒充：错的归属比没有归属更坏，agent 会以为能随手停。
    /// </summary>
    public const string Unknown = "unknown";

    /// <summary>把一个自由字符串规范化成三个合法值之一（大小写/空白不敏感）。</summary>
    public static string Normalize(string? owner) => owner?.Trim().ToLowerInvariant() switch
    {
        Agent => Agent,
        User => User,
        _ => Unknown,
    };
}
