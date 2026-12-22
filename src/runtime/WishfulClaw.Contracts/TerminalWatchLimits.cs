namespace WishfulClaw.Contracts;

/// <summary>T-656：终端长任务 watch 的 idleMs 上下限与默认值。</summary>
/// <remarks>
/// 之前 Agent 层（AgentRuntimeTerminalExecutor）硬编码 200 / 600000，
/// Worker 层（TerminalWatchRegistry.MinIdleMs / MaxIdleMs）又有一份字面量 ——
/// 改一处会静默漂移成「一头放行、一头拒」。收进 Contracts，两层共用一份。
/// </remarks>
public static class TerminalWatchLimits
{
    public const int DefaultIdleMs = 3000;
    public const int MinIdleMs = 200;
    public const int MaxIdleMs = 600000;
}
