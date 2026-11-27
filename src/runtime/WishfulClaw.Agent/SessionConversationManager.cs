using System.Collections.Concurrent;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Static registry mapping sessionId → <see cref="SessionConversation"/>.
///
/// **T-040（2026-11-05）修正**：原注释写「entries are removed on session switch」，
/// 但全仓实测 `Remove` 只在**删会话**和**subagent/goal 结束**两处调用 ——
/// **普通切换会话不释放**。
///
/// 滞留条目的真实来源是「**发过消息**的会话」（会话前后端分离，纯切换不建条目）：
/// 每个发过消息的会话都留在这儿，带着「解析后对象 + wire JSON」两份；跑完不会自己消失，
/// 直到会话被删除。压缩只让**单个**会话变小，从不让**别的**会话退出 —— 所以多会话累加
/// 就是 GB 级，且永远不会自己掉。这就是 worker `ws` 只涨不降的结构性来源。
///
/// 现在补上 **闲置淘汰**：超过 <see cref="IdleEvictionMs"/> 没被访问的会话会被丢掉。
/// 丢掉是安全的 —— `AgentLoop.cs:89` 的逻辑是「`MessageCount == 0` 就从 DB 懒恢复」，
/// 下次进这个会话会自动重建。唯一会丢的是 status bar 上的 cache hit/miss 累积计数
/// （`SessionConversation._sessCacheHit`），那是展示指标，不影响功能。
/// </summary>
public static class SessionConversationManager
{
    private static readonly ConcurrentDictionary<string, SessionConversation> _sessions = new(StringComparer.Ordinal);

    /// <summary>
    /// T-040：闲置多久后淘汰。2 小时。
    ///
    /// 取值依据（2026-11-05 与作者确认）：
    /// - **会话是前后端分离的** —— 单纯切换会话不写后端、不建 `SessionConversation`，
    ///   所以这里滞留的条目只来自「**发过消息**的会话」，不是「切过的会话」；
    /// - 原设计假设「压缩时只重置单个会话，总量不会太大」—— 该假设在单会话成立，
    ///   在多会话累加时不成立：压缩让一个会话变小，却从不让别的会话退出；
    /// - 实际痛点正是「已经空闲 2 小时了，那条会话还在占着」。所以 2 小时对齐痛点，
    ///   而不是我一开始拍的 30 分钟 —— 太短会把「切回去继续聊」变成一次全量 DB restore。
    ///
    /// T-138（2026-11-07）：改成可被 `WISHFUL_CLAW_SESSION_IDLE_MS` 覆盖，**默认值不变**。
    /// 理由：这条闸从上线至今 `reason=idle` 零条命中，因为验它必须让 worker 连续活过
    /// 2 小时且带着已建立的会话条目 —— 靠等没法学。同族先例：`WISHFUL_CLAW_SLOW_MS`、
    /// `WISHFUL_CLAW_MAX_CONCURRENT_REQUESTS` 都是可调参数。
    /// 生产环境不设这个变量，行为与 2 小时常量逐字节等价。
    /// </summary>
    private const double DefaultIdleEvictionMs = 2 * 60 * 60 * 1000;

    /// <summary>T-138：实际生效的闲置阈值（env 可覆盖，默认 2 小时）。见 <see cref="DefaultIdleEvictionMs"/>。</summary>
    private static readonly double IdleEvictionMs = ResolveIdleEvictionMs();

    private static double ResolveIdleEvictionMs()
    {
        var raw = Environment.GetEnvironmentVariable("WISHFUL_CLAW_SESSION_IDLE_MS");
        if (!string.IsNullOrWhiteSpace(raw)
            && double.TryParse(raw, System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out var ms)
            && ms > 0)
        {
            WorkerLog.Warn(
                $"session idle eviction threshold overridden by WISHFUL_CLAW_SESSION_IDLE_MS={raw}ms " +
                $"(default {DefaultIdleEvictionMs}ms) (T-138)");
            return ms;
        }
        return DefaultIdleEvictionMs;
    }

    /// <summary>
    /// T-040：常驻上限。闲置时间压不住「一天发了十几个会话」的情况，所以再加一条容量闸。
    ///
    /// 取 8：桌面 Agent 的活跃上下文基本是「手头这一两个任务」，8 条足够覆盖来回，
    /// 又能在极端情况下把内存兜住。超额按最久未访问砍。
    ///
    /// T-138：同样允许 `WISHFUL_CLAW_SESSION_MAX_RETAINED` 覆盖，默认仍是 8。
    /// </summary>
    private const int DefaultMaxRetainedSessions = 8;

    private static readonly int MaxRetainedSessions = ResolveMaxRetainedSessions();

    private static int ResolveMaxRetainedSessions()
    {
        var raw = Environment.GetEnvironmentVariable("WISHFUL_CLAW_SESSION_MAX_RETAINED");
        if (!string.IsNullOrWhiteSpace(raw)
            && int.TryParse(raw, System.Globalization.NumberStyles.Integer,
                System.Globalization.CultureInfo.InvariantCulture, out var n)
            && n > 0)
        {
            WorkerLog.Warn(
                $"session cache capacity overridden by WISHFUL_CLAW_SESSION_MAX_RETAINED={raw} " +
                $"(default {DefaultMaxRetainedSessions}) (T-138)");
            return n;
        }
        return DefaultMaxRetainedSessions;
    }

    /// <summary>
    /// T-138：后台清扫周期。默认 `min(10 分钟, 阈值/4)`。
    ///
    /// 为什么要跟着阈值走：阈值写死 2 小时时，10 分钟粒度完全够用；但阈值一旦被
    /// `WISHFUL_CLAW_SESSION_IDLE_MS` 调到秒级，写死 10 分钟就意味着「阈值生效了，
    /// 扫描还没到」—— 那时看到的内存和日志都说明不了阈值本身对不对。
    /// 除以 4 是为了在一个阈值窗口内至少扫到一次，不会因为恰好错过而漏判。
    /// </summary>
    public static TimeSpan SweepPeriod
    {
        get
        {
            var byThreshold = TimeSpan.FromMilliseconds(IdleEvictionMs / 4.0);
            var cap = TimeSpan.FromMinutes(10);
            return byThreshold < cap ? byThreshold : cap;
        }
    }

    /// <summary>
    /// Gets or creates a SessionConversation for the given sessionId.
    /// </summary>
    public static SessionConversation GetOrCreate(string sessionId)
    {
        if (string.IsNullOrEmpty(sessionId))
        {
            // Fallback: use a synthetic key so empty-sessionId calls don't collide
            sessionId = "__default__";
        }

        var session = _sessions.GetOrAdd(sessionId, _ => new SessionConversation());
        session.Touch();
        Sweep(sessionId);
        return session;
    }

    /// <summary>
    /// Tries to get an existing SessionConversation without creating one.
    /// Returns null if not found.
    /// </summary>
    public static SessionConversation? TryGet(string sessionId)
    {
        if (string.IsNullOrEmpty(sessionId))
        {
            sessionId = "__default__";
        }

        return _sessions.TryGetValue(sessionId, out var session) ? session : null;
    }

    /// <summary>
    /// Removes and returns the SessionConversation for the given sessionId.
    /// Used on session switch to clear stale state.
    /// </summary>
    public static void Remove(string sessionId)
    {
        if (string.IsNullOrEmpty(sessionId))
        {
            sessionId = "__default__";
        }

        _sessions.TryRemove(sessionId, out _);
    }

    /// <summary>
    /// Clears all sessions — used on app shutdown or full reset.
    /// </summary>
    public static void ClearAll()
    {
        _sessions.Clear();
    }

    /// <summary>
    /// T-039（2026-11-05）：当前驻留在进程里的会话数，以及每个会话的 wire 消息条数。
    ///
    /// 这个注册表**没有上限、没有淘汰**：`Remove` 只在「会话被删除」和「subagent/goal
    /// 结束」两处调用，普通切换会话不释放。滞留的是「**发过消息**的会话」，每个带着
    /// 「解析后对象 + wire JSON」两份。给运维/诊断一个能直接读的数，
    /// 避免继续靠 `managed` 猜是哪一块。
    /// </summary>
    public static IReadOnlyDictionary<string, long> SnapshotSizes()
    {
        var result = new Dictionary<string, long>(_sessions.Count, StringComparer.Ordinal);
        foreach (var pair in _sessions)
        {
            result[pair.Key] = pair.Value.MessageCount;
        }
        return result;
    }

    /// <summary>
    /// T-043（2026-11-05）：每个驻留会话里，wire 消息中**图片 base64 的字符总量**。
    ///
    /// 存在的理由：`_wireConversation` 会原样保留每一张历史截图（模型要看图，
    /// 不能像落库那样剥掉），而 `MessageCount` 只告诉你「几条消息」，看不出
    /// 「这里面压着几百 MB 的图」。排查时这一项才是能直接对上是哪块内存的数。
    ///
    /// 实现刻意廉价：只扫 wire 层、只找 `"image"` 后跟 `"base64"` 的形状，
    /// 不做 `JsonDocument.Parse`（那会把整条消息再复制一遍，正好是最贵的一步）。
    /// 扫的是原始 JSON 文本，长度即近似字节量 —— 诊断用途不需要精确到字节。
    /// </summary>
    public static IReadOnlyDictionary<string, long> SnapshotImagePayloadChars()
    {
        var result = new Dictionary<string, long>(_sessions.Count, StringComparer.Ordinal);
        foreach (var pair in _sessions)
        {
            result[pair.Key] = pair.Value.CountImagePayloadChars();
        }
        return result;
    }

    /// <summary>
    /// T-039：驻留会话数。挖内存时先看这个数有没有随「发过消息的会话数」线性增长。
    /// </summary>
    public static int Count => _sessions.Count;

    /// <summary>
    /// T-040：后台时钟驱动的闲置淘汰。**只按时间，不按容量**。
    ///
    /// 为什么和 <see cref="Sweep"/> 分开：容量闸只应在「有新会话进来、要腾地方」时生效，
    /// 后台定时器不该在没有新请求的时候去砍容量 —— 那会在用户正在读某个老会话时
    /// 无声地把它清掉，切回去就得重走一次全量 DB restore。
    /// 而时间闸相反：闲置够久就该释放，不需要「有人在等位置」这个前提。
    ///
    /// 由 `Program.cs` 的 `Timer` 每 10 分钟调用一次。
    /// </summary>
    public static void SweepIdle()
    {
        if (_sessions.Count == 0)
        {
            return;
        }

        // 先收集再删：`ConcurrentDictionary` 遍历时改动虽然是安全的（枚举器是快照语义），
        // 但那是实现细节，不该靠它。收集一遍不贵 —— 这条路径每 10 分钟才走一次。
        var candidates = new List<EvictionCandidate>(_sessions.Count);
        foreach (var pair in _sessions)
        {
            if (IsProtectedKey(pair.Key)) continue;
            // T-133：`__goal__` 仅在跑时保护；不在跑就走时间闸。
            if (IsRunningGoalKey(pair.Key)) continue;
            candidates.Add(new EvictionCandidate(pair.Key, pair.Value.IdleMilliseconds));
        }

        // T-080：后台时钟**只走时间闸**，不砍容量。理由见方法注释。
        foreach (var doomed in SelectEvictions(candidates, IdleEvictionMs, maxRetained: 0))
        {
            Evict(doomed.Key, doomed.Reason);
        }
    }

    /// <summary>一个待判定是否淘汰的会话。</summary>
    internal readonly struct EvictionCandidate
    {
        public EvictionCandidate(string key, double idleMilliseconds)
        {
            Key = key;
            IdleMilliseconds = idleMilliseconds;
        }

        public string Key { get; }
        public double IdleMilliseconds { get; }
    }

    /// <summary>一条淘汰决定，连同**它为什么被淘汰**。</summary>
    internal readonly struct EvictionDecision
    {
        public EvictionDecision(string key, string reason)
        {
            Key = key;
            Reason = reason;
        }

        public string Key { get; }

        /// <summary>`idle`（闲置超时）或 `capacity`（容量超出）。</summary>
        public string Reason { get; }
    }

    /// <summary>
    /// T-080：淘汰决策的纯函数内核 —— 不碰 static 字典、不读时钟、不写日志。
    ///
    /// 为什么要抽出来：`Sweep` / `SweepIdle` 原先各自内联一套判定，**两套都没有测试**。
    /// 而这里的判据全是「差一个」型错误的高发区 —— `overflow` 的 `+1`、排序方向、
    /// 时间闸与容量闸的先后。写进 static 字典里就只能靠起进程跑两小时去验。
    ///
    /// 语义（与 T-040 原实现逐条等价）：
    /// - `candidates` 必须**已排除** keepKey 与受保护前缀，否则会误淘汰正在用的会话；
    /// - 第一档：`idle >= idleEvictionMs` 一律淘汰，原因 `idle`；
    /// - 第二档：仅当 `maxRetained > 0` 时生效。`retained = 幸存者 + keepKey(1)`，
    ///   超出部分按**最久未访问**（idle 大的先）砍，原因 `capacity`。
    ///
    /// ⚠️ `+ 1` 是 keepKey 自己，**不含受保护项**（`__subagent__` / `__default__`）。
    /// 也就是说受保护项不占容量预算 —— 这是 T-040 的既有口径，本轮只做可测化、
    /// 不趁机改行为。它们本来就由各自执行器在结束时显式 `Remove`。
    ///
    /// T-133（2026-11-07）：`__goal__` **已从受保护项移出**，因此它**计入**容量预算。
    /// 只在「正在跑」时由调用方过滤掉，见 `IsRunningGoalKey`。
    /// </summary>
    internal static List<EvictionDecision> SelectEvictions(
        IReadOnlyList<EvictionCandidate> candidates,
        double idleEvictionMs,
        int maxRetained
    )
    {
        var decisions = new List<EvictionDecision>();
        if (candidates.Count == 0)
        {
            return decisions;
        }

        var survivors = new List<EvictionCandidate>(candidates.Count);
        foreach (var candidate in candidates)
        {
            if (candidate.IdleMilliseconds >= idleEvictionMs)
            {
                decisions.Add(new EvictionDecision(candidate.Key, "idle"));
            }
            else
            {
                survivors.Add(candidate);
            }
        }

        if (maxRetained <= 0)
        {
            return decisions;
        }

        var overflow = survivors.Count + 1 - maxRetained;
        if (overflow <= 0)
        {
            return decisions;
        }

        // 最久未访问的先砍：idle 大 = 更久没碰过。
        survivors.Sort(static (a, b) => b.IdleMilliseconds.CompareTo(a.IdleMilliseconds));
        for (var i = 0; i < overflow && i < survivors.Count; i++)
        {
            decisions.Add(new EvictionDecision(survivors[i].Key, "capacity"));
        }

        return decisions;
    }

    /// <summary>
    /// T-040：闲置淘汰。两档：
    ///
    /// 1. **时间**：闲置超过 <see cref="IdleEvictionMs"/> 的直接丢；
    /// 2. **容量**：仍超过 <see cref="MaxRetainedSessions"/> 时，按最后访问时间从旧到新砍。
    ///
    /// 保护项：`keepKey`（当前正在用的这个）与 `__default__`；
    /// `__subagent__` 前缀同样受保护 —— 那些由 `SubAgentExecutor` 在 `finally` 里显式
    /// `Remove`，覆盖了所有退出路径，提前丢掉会让正在跑的子任务拿不到自己的对话。
    ///
    /// T-133（2026-11-07）：`__goal__` 不再整类保护，改由 `IsRunningGoalKey` 按
    /// 「是否正在跑」放行 —— 理由见该方法注释。
    ///
    /// 开销：每次 `GetOrCreate` 走一遍，字典通常只有个位数到几十条，可忽略。
    /// </summary>
    private static void Sweep(string keepKey)
    {
        if (_sessions.Count <= 1)
        {
            return;
        }

        var candidates = new List<EvictionCandidate>(_sessions.Count);
        foreach (var pair in _sessions)
        {
            if (pair.Key == keepKey) continue;
            if (IsProtectedKey(pair.Key)) continue;
            // T-133：`__goal__` 仅在跑时保护；不在跑就走两条闸。
            if (IsRunningGoalKey(pair.Key)) continue;
            candidates.Add(new EvictionCandidate(pair.Key, pair.Value.IdleMilliseconds));
        }

        // T-080：判定逻辑抽到 `SelectEvictions`（纯函数，可单测）。
        // 这里只负责「取快照 → 按决定执行」，不再内联一套必须靠起进程才能验的判据。
        foreach (var doomed in SelectEvictions(candidates, IdleEvictionMs, MaxRetainedSessions))
        {
            Evict(doomed.Key, doomed.Reason);
        }
    }

    private static bool IsProtectedKey(string key)
    {
        return key.StartsWith("__subagent__", StringComparison.Ordinal)
            || key == "__default__";
    }

    /// <summary>
    /// T-133（2026-11-07）：`__goal__` 从「整类永不淘汰」收窄成「**仅在跑时**不淘汰」。
    ///
    /// 原口径（T-040）把 `__goal__` 和 `__subagent__` 一起划进受保护前缀，理由是
    /// 「由各自的执行器在结束时显式 `Remove`」。这对 `__subagent__` 成立 ——
    /// `SubAgentExecutor.cs:166-174` 的清理写在 `finally` 里，成功/失败/取消/抛异常
    /// 都会经过。但对 `__goal__` **不成立**：清理点在 `DisposeEventRunState()`，
    /// 只在 `isTerminal` 路径被调用（`GoalOrchestratorCompletion.cs:58/75`），
    /// 而 failed-but-active 的 Goal 按设计留在 `ActiveGoals` 以便 Resume。
    /// 结果：失败的 Goal 既等不到终态清理，也不被两条闸碰，永久驻留。
    ///
    /// 现在改走「第三态」—— 保护，但仅在运行中：
    /// - 正在跑（`RunState == running` 或 `RunTask` 未完成）→ 跳过，绝不淘汰；
    /// - 没在跑 → 进候选列表，与普通会话同规则（闲置 2 小时 / 容量 8 条）。
    ///
    /// 淘汰的代价已核实（见 `GoalOrchestrator.IsGoalConversationRunning` 注释）：
    /// `__goal__` 会话不落库，淘汰 == 一次进程重启后点 Resume，不丢持久数据。
    /// </summary>
    private static bool IsRunningGoalKey(string key)
    {
        return key.StartsWith("__goal__", StringComparison.Ordinal)
            && GoalOrchestrator.IsGoalConversationRunning(key);
    }

    private static void Evict(string key, string reason)
    {
        if (_sessions.TryRemove(key, out _))
        {
            // T-080：reason 必须是实参。原来这里写死 `reason=idle`，
            // 容量淘汰（用户一天开了十几个会话）也记成 idle —— 排查时会被
            // 引到「闲置了两小时」上去，而那根本不是当时发生的事。
            WorkerLog.Warn(
                $"session conversation evicted key={key} resident={_sessions.Count} " +
                $"reason={reason} (T-040)");
        }
    }
}
