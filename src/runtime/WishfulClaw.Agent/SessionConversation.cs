using System.Collections.Concurrent;
using System.Text.Json;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Per-session conversation state manager.
/// Holds the parsed conversation (<see cref="Conversation"/>) and the wire-format
/// messages (<see cref="WireConversation"/>) so that subsequent agent runs within
/// the same session can append incrementally instead of rebuilding from scratch.
///
/// This is the C# equivalent of Reasonix's <c>internal/agent/session.go</c> Session,
/// but stripped of persistence (the renderer DB handles that). The key benefit:
/// the prefix portion of the conversation stays byte-stable across turns, which
/// is essential for Anthropic prefix cache hits.
/// </summary>
public sealed partial class SessionConversation
{
    private readonly object _lock = new();
    private List<AgentRuntimeChatMessage> _conversation = [];
    private List<JsonElement> _wireConversation = [];
    private readonly Dictionary<long, string> _injectedMemoryFingerprints = [];
    private long _version;
    private int _compactionWatermark;

    /// <summary>
    /// Message count at the last successfully applied compaction. Prevents the
    /// same compressed conversation from re-entering compaction immediately while
    /// still allowing a later turn to compact newly appended data.
    /// </summary>
    public int CompactionWatermark
    {
        get
        {
            lock (_lock)
            {
                return _compactionWatermark;
            }
        }
    }

    public void MarkCompactionWatermark(int messageCount)
    {
        lock (_lock)
        {
            _compactionWatermark = Math.Max(_compactionWatermark, messageCount);
        }
    }

    /// <summary>
    /// Sets the compaction watermark to the current message count after a compression that
    /// actually shrank the conversation. Unlike <see cref="MarkCompactionWatermark"/> this may
    /// move the watermark DOWN — which is the point: the wire just got shorter, so the next
    /// turn's appended messages must be able to reopen the compression gate (S-95).
    /// </summary>
    public void ResetCompactionWatermark(int messageCount)
    {
        lock (_lock)
        {
            _compactionWatermark = messageCount;
        }
    }

    public bool NeedsMemoryInjection(long memoryId, string contentFingerprint)
    {
        lock (_lock)
        {
            return !_injectedMemoryFingerprints.TryGetValue(memoryId, out var current)
                || !string.Equals(current, contentFingerprint, StringComparison.Ordinal);
        }
    }

    public void MarkMemoryInjected(long memoryId, string contentFingerprint)
    {
        lock (_lock)
        {
            _injectedMemoryFingerprints[memoryId] = contentFingerprint;
        }
    }

    // Session-level cumulative cache counters (LA Reasonix's sessCacheHit/sessCacheMiss).
    // Atomic: the run loop accumulates them while the status bar reads them.
    // NOT reset on compaction -- the aggregate never craters when the prefix is summarized away.
    private long _sessCacheHit;
    private long _sessCacheMiss;

    /// <summary>
    /// Cumulative cache-hit prompt tokens across every API call this session.
    /// </summary>
    public long SessionCacheHit => Interlocked.Read(ref _sessCacheHit);

    /// <summary>
    /// Cumulative cache-miss prompt tokens across every API call this session.
    /// </summary>
    public long SessionCacheMiss => Interlocked.Read(ref _sessCacheMiss);

    /// <summary>
    /// Accumulate cache hit/miss tokens from a single API call.
    /// Thread-safe via Interlocked.
    /// </summary>
    public void AccumulateCacheTokens(int hit, int miss)
    {
        if (hit > 0) Interlocked.Add(ref _sessCacheHit, hit);
        if (miss > 0) Interlocked.Add(ref _sessCacheMiss, miss);
    }

    /// <summary>
    /// Reset cache counters -- called on Initialize (full session restore).
    /// </summary>
    public void ResetCacheTotals()
    {
        Interlocked.Exchange(ref _sessCacheHit, 0);
        Interlocked.Exchange(ref _sessCacheMiss, 0);
    }

    /// <summary>
    /// Number of wire messages currently stored.
    /// Safe to call from any thread.
    /// </summary>
    public int MessageCount
    {
        get
        {
            lock (_lock)
            {
                return _wireConversation.Count;
            }
        }
    }

    /// <summary>
    /// T-040（2026-11-05）：最后一次被访问的单调时间戳（`Stopwatch.GetTimestamp()`）。
    ///
    /// `SessionConversationManager` 是进程级 static 字典，普通切换会话不会释放 ——
    /// 用户切过的每个会话都留着「解析后对象 + wire JSON」两份。淘汰需要一个
    /// 「这块多久没用了」的判据，用单调时钟而不是 `DateTime`：不受系统时间调整影响。
    /// </summary>
    private long _lastTouched = System.Diagnostics.Stopwatch.GetTimestamp();

    /// <summary>T-040：标记刚刚被访问过（LRU 淘汰用）。</summary>
    public void Touch()
    {
        Interlocked.Exchange(ref _lastTouched, System.Diagnostics.Stopwatch.GetTimestamp());
    }

    /// <summary>T-040：距上次访问过了多少毫秒。</summary>
    public double IdleMilliseconds
    {
        get
        {
            var now = System.Diagnostics.Stopwatch.GetTimestamp();
            var then = Interlocked.Read(ref _lastTouched);
            return (now - then) * 1000.0 / System.Diagnostics.Stopwatch.Frequency;
        }
    }

    /// <summary>
    /// Monotonically increasing version, bumped on every mutation.
    /// Useful for detecting whether the conversation changed between two snapshots.
    /// </summary>
    public long Version
    {
        get
        {
            lock (_lock)
            {
                return _version;
            }
        }
    }

    /// <summary>
    /// Initializes the conversation from a full set of wire messages.
    /// This replaces any existing state — use on first turn, session restore,
    /// or when the frontend explicitly sends a full history.
    /// </summary>
    /// <param name="wireMessages">Full wire-format messages from the frontend.</param>
    /// <param name="conversation">Parsed conversation (caller provides to avoid double-parsing).</param>
    public void Initialize(IReadOnlyList<JsonElement> wireMessages, List<AgentRuntimeChatMessage> conversation)
    {
        lock (_lock)
        {
            _wireConversation = [.. wireMessages];
            _conversation = conversation;
            _injectedMemoryFingerprints.Clear();
            _compactionWatermark = 0;
            _version++;
            // T-046：从 DB 恢复的老会话也可能带一堆内联图（S-224 之前落库的），
            // 进门先按预算收一次，别等压缩。
            // T-627 刻意**不**在这里跨轮清账：Initialize 是「装载」，不是「新一轮」。
            // 真正的新一轮一定会走 Append（AgentLoop 的两个入口都是先装载后 Append），
            // 那里清也一样。装载阶段交给 ImageUploadBudget 兵底，免得把「诊断量」
            // （CountImagePayloadChars）按还没发生的轮次先改小。
            InlineImageBudget.Trim(_wireConversation);
            // T-7.2: validate once on first load (including DB restore) — historical
            // data may contain unpaired tool_use (e.g. an interruption from before the
            // fix shipped). Messages that arrive afterwards are kept paired at write
            // time by T-7.1, so this never runs on the hot path again.
            RepairToolPairing();
        }
        // NOTE: Cache counters are NOT reset here. They accumulate across the
        // entire session lifetime and only reset on Clear() (session switch).
        // This matches Reasonix's design where sessCacheHit/sessCacheMiss
        // survive compaction and full re-init.
    }

    /// <summary>
    /// Initializes the conversation only when it is still empty, with the
    /// emptiness check and the replacement performed under the same lock.
    /// Returns false when messages already exist (a live run populated the
    /// session, or a concurrent restore won the race) so a late restore can
    /// never clobber in-flight conversation state.
    /// </summary>
    public bool InitializeIfEmpty(IReadOnlyList<JsonElement> wireMessages, List<AgentRuntimeChatMessage> conversation)
    {
        lock (_lock)
        {
            if (_wireConversation.Count > 0) return false;
            _wireConversation = [.. wireMessages];
            _conversation = conversation;
            _injectedMemoryFingerprints.Clear();
            _compactionWatermark = 0;
            _version++;
            InlineImageBudget.Trim(_wireConversation);   // T-046
            RepairToolPairing();   // T-7.2: first-load validation, see Initialize
            return true;
        }
    }

    /// <summary>
    /// Appends incremental wire messages and their parsed equivalents.
    /// The existing prefix is untouched — this is the cache-friendly path.
    /// </summary>
    public void Append(IReadOnlyList<JsonElement> wireMessages, List<AgentRuntimeChatMessage> conversation)
    {
        lock (_lock)
        {
            _wireConversation.AddRange(wireMessages);
            _conversation.AddRange(conversation);
            // A new user turn makes the previous compaction watermark stale;
            // allow the next oversized request to compact the newly grown context.
            _compactionWatermark = 0;
            _version++;
            // T-627：新一轮开始，上一轮的图一律占位，只留这一轮用户刚发的。
            // 先清历史再算预算：清完账之后 Trim 基本无事可做，预算只当兵底。
            InlineImageBudget.PlaceholdHistoryImages(_wireConversation);
            // T-046：用户又发了一条 —— 贴图 / 重发历史都从这里进来，是图片预算最容易失守的入口。
            InlineImageBudget.Trim(_wireConversation);
        }
    }

    /// <summary>
    /// Appends a single assistant message (used during the agent loop to add
    /// the model's response and tool results without going through the wire format).
    /// </summary>
    public void AppendInLoop(AgentRuntimeChatMessage message, JsonElement wireMessage)
    {
        lock (_lock)
        {
            _conversation.Add(message);
            _wireConversation.Add(wireMessage);
            _version++;
            // T-046：工具结果（截图 / Read 图）走这条，是循环里唯一高频长大的入口。
            InlineImageBudget.Trim(_wireConversation);
        }
    }

    /// <summary>
    /// Replaces the entire conversation — used after context compression
    /// truncates the message history.
    /// </summary>
    public void Replace(List<AgentRuntimeChatMessage> conversation, List<JsonElement> wireConversation)
    {
        lock (_lock)
        {
            _conversation = conversation;
            _wireConversation = wireConversation;
            _injectedMemoryFingerprints.Clear();
            _version++;
            InlineImageBudget.Trim(_wireConversation);   // T-046
        }
    }

    /// <summary>
    /// Clears all state — used on session switch or explicit reset.
    /// </summary>
    public void Clear()
    {
        lock (_lock)
        {
            _conversation = [];
            _wireConversation = [];
            _injectedMemoryFingerprints.Clear();
            _version++;
        }
        ResetCacheTotals();
    }


    /// <summary>
    /// Gets a reference to the managed conversation list.
    /// The caller (AgentLoop) mutates this list in place during the loop —
    /// additions are tracked via <see cref="AppendInLoop"/>.
    /// Returns the live reference, not a copy, for zero-alloc iteration.
    /// </summary>
    public List<AgentRuntimeChatMessage> GetConversation()
    {
        lock (_lock)
        {
            return _conversation;
        }
    }

    /// <summary>
    /// Gets a reference to the managed wire conversation list.
    /// Same live-reference semantics as <see cref="GetConversation"/>.
    /// </summary>
    public List<JsonElement> GetWireConversation()
    {
        lock (_lock)
        {
            return _wireConversation;
        }
    }

    /// <summary>
    /// T-043（2026-11-05）：wire 层里图片 base64 的字符总量（近似字节量）。
    ///
    /// **为什么要单独数它**：截图工具的结果是 `[{"type":"image","source":
    /// {"type":"base64","data":"…几百 KB…"}}]`，这段内容必须原样留在对话里给模型看
    /// （落库时渲染层会剥掉，worker 不能剥）。于是它成了「一个发了很多次消息的会话
    /// 内部为什么能占到 GB」最直接的嫌疑人，而 `MessageCount` 完全看不出这一点。
    ///
    /// **为什么不用 `JsonDocument.Parse`**：那会为每条消息重新建一棵 DOM，
    /// 局部性极差，一张 3 MB 的图 parse 一次就多一份 3 MB —— 诊断函数不该比被诊断的
    /// 东西还贵。这里只做 `GetRawText()`（`JsonElement` 在解析输入流时已持有原文切片）
    /// 加一次 `IndexOf`，命中数量级足够定位。
    ///
    /// **T-046 起改口径**：原来这里数的是「带图那条消息的**整条文本**长度」，
    /// 与它自己的说明「图片 base64 的字符总量」并不一致（工具结果的文字说明、
    /// 路径、JSON 结构全被算进去了）。现在统一走 `InlineImageBudget.Measure`：
    /// 只数 `source.data` 的字符数，且用 `ValueSpan` **零分配**——原来的
    /// `GetRawText()` 会给每条带图消息再复制一份 1~3 MB 的字符串，诊断一次就多一份大对象。
    /// </summary>
    public long CountImagePayloadChars()
    {
        lock (_lock)
        {
            return InlineImageBudget.Measure(_wireConversation);
        }
    }
}
