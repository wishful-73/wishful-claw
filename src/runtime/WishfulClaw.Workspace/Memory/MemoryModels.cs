namespace WishfulClaw.Workspace.Memory;

/// <summary>
/// Memory priority — influences retention/demotion behaviour.
/// Directly adopted from KodaClaw's priority system.
/// Demotion is driven by priority weight × idle time against memory_entries.status
/// (active → warm → cold); see the daily memory organization plan.
/// </summary>
public enum MemoryPriority
{
    /// <summary>Core identity / values — never demote.</summary>
    Permanent,

    /// <summary>Important decisions, long-term context — demote only when clearly stale.</summary>
    Lasting,

    /// <summary>General entries, tech lessons, bug notes — demote after 30+ days inactive (default).</summary>
    Standard,

    /// <summary>Transient info — demote after 7 days.</summary>
    Ephemeral
}

/// <summary>
/// A search result hit with relevance score.
/// </summary>
public sealed record MemorySearchResult
{
    public required long Id { get; init; }
    public required string Title { get; init; }
    public required string Content { get; init; }
    public required string Scope { get; init; }
    public required string Priority { get; init; }
    public required string Status { get; init; }
    public DateTimeOffset UpdatedAt { get; init; }

    /// <summary>
    /// Relevance score (higher = more relevant). Derived from FTS5 bm25 rank
    /// for trigram matches; null for LIKE fallback hits which have no rank.
    /// </summary>
    public double? Score { get; init; }
}

/// <summary>
/// Structured recall outcome for visibility: what was injected (if anything)
/// and why nothing was injected otherwise.
/// </summary>
public sealed record MemoryRecallOutcome
{
    /// <summary>Formatted injection block, or null when nothing was injected.</summary>
    public string? InjectedText { get; init; }

    /// <summary>Entries that were actually injected.</summary>
    public IReadOnlyList<MemorySearchResult> InjectedHits { get; init; } = [];

    /// <summary>One of: injected, already_injected, no_match, filtered_by_threshold, empty_message.</summary>
    public required string Reason { get; init; }
}

/// <summary>
/// Statistics for memory dashboard.
/// </summary>
public sealed record MemoryStats
{
    public int HotCount { get; init; }
    public int WarmCount { get; init; }
    public int ColdCount { get; init; }
    public int TopicsCount { get; init; }
    public int DailyCount { get; init; }
}
