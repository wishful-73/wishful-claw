using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Workspace.Memory;

namespace WishfulClaw.Agent;

/// <summary>
/// Memory recall injection — runs on iteration 1 to search memories
/// and inject relevant results as an untrusted user message.
/// </summary>
internal static partial class AgentLoop
{
    /// <summary>
    /// Searches memory for relevant entries based on the latest user message
    /// and injects them into the conversation as untrusted reference data.
    /// </summary>
    private static async Task TryInjectMemoryRecallAsync(
        JsonElement parameters,
        List<AgentRuntimeChatMessage> conversation,
        SessionConversation sessionConversation,
        AgentRuntimeRunState state,
        IWorkerRequestContext context)
    {
        try
        {
            var memorySearch = ToolModuleState.MemorySearch;
            if (memorySearch is null)
                return;

            // T-708：回执（后台子 agent / 终端任务）不是用户的话，不能当召回查询词 ——
            // 回执堆在尾部时，查询词会变成「[Background Sub-Agent Completed] ID: ... Report: ...」。
            var userMessage = FindLatestRealUserMessageText(conversation);

            if (string.IsNullOrWhiteSpace(userMessage))
                return;

            // S-92: the latest user message carries transient blocks that
            // InjectTransientPrefix (and this method, when it injects) appended —
            // <memory-recall> / <memory-update> / <current_time>. Recall must run on
            // the user's own words: the block tags, the injected note list and the
            // timestamp otherwise eat the refiner's variant budget. Only the search
            // query is stripped — the conversation text is left untouched (the
            // <current_time> Contains guard in InjectTransientPrefix depends on it).
            var recallQuery = StripInjectedBlocks(userMessage);
            if (string.IsNullOrWhiteSpace(recallQuery))
                return;

            var runContext = AgentRunContextPolicy.Resolve(parameters);
            var projectId = runContext.Scope == "project"
                ? JsonHelpers.GetString(parameters, "projectId")
                : null;
            var sshConnectionId = runContext.Scope == "project"
                ? JsonHelpers.GetString(parameters, "sshConnectionId")
                : null;
            var workingFolder = runContext.Scope == "project"
                ? JsonHelpers.GetString(parameters, "workingFolder")
                : null;

            string scope;
            if (!string.IsNullOrWhiteSpace(sshConnectionId))
            {
                var scopeId = !string.IsNullOrWhiteSpace(projectId) ? projectId : sshConnectionId;
                scope = $"project:ssh:{scopeId}";
            }
            else if (!string.IsNullOrWhiteSpace(workingFolder))
            {
                scope = $"project:{workingFolder}";
            }
            else
            {
                scope = "global";
            }

            var recall = new MemoryRecallService(
                memorySearch,
                new ContextBudgetPlanner(),
                memorySearch as IMemoryReheat);

            // Recall tuning comes from renderer settings via run params;
            // defaults preserve the previous hard-coded behaviour.
            var maxNotes = JsonHelpers.GetInt(parameters, "memoryRecallMaxNotes", 5);
            var maxChars = JsonHelpers.GetInt(parameters, "memoryRecallMaxChars", 4000);
            var minScore = JsonHelpers.GetDoubleNullable(parameters, "memoryRecallMinScore") ?? 0;
            var globalFallback = JsonHelpers.GetBool(parameters, "memoryRecallGlobalFallback", true);

            bool ShouldInject(MemorySearchResult hit)
            {
                var fingerprint = CreateMemoryFingerprint(hit);
                return sessionConversation.NeedsMemoryInjection(hit.Id, fingerprint);
            }

            var outcome = await recall.TryInjectRecallAsync(
                recallQuery, scope,
                maxChars: maxChars, maxNotes: maxNotes,
                minScore: minScore, globalFallback: globalFallback,
                state.CancellationToken,
                candidateFilter: ShouldInject);

            var injected = outcome.InjectedText;
            if (!string.IsNullOrWhiteSpace(injected))
            {
                var recallBlock = $"<memory-recall>\n{injected}\n</memory-recall>\n\n";
                state.PendingMemoryRecall = recallBlock;
                
                // Append to the conversation's last real user message (T-708 后续：回执与压缩摘要都不算),
                // AFTER the <current_time> block that InjectTransientPrefix already added (S-231: blocks go last).
                var injectedIntoConversation = false;
                for (var i = conversation.Count - 1; i >= 0; i--)
                {
                    if (ContextCompression.IsRealUserTurn(conversation[i]))
                    {
                        conversation[i] = conversation[i] with { Text = AppendTransientBlock(conversation[i].Text, recallBlock) };
                        injectedIntoConversation = true;
                        break;
                    }
                }

                if (injectedIntoConversation)
                {
                    foreach (var hit in outcome.InjectedHits)
                        sessionConversation.MarkMemoryInjected(hit.Id, CreateMemoryFingerprint(hit));
                }
                WorkerLog.Info($"memory recall injected runId={state.RunId} hits={outcome.InjectedHits.Count} length={injected.Length}");
            }
            else
            {
                WorkerLog.Info($"memory recall: nothing injected runId={state.RunId} reason={outcome.Reason}");
            }

            // Recall diagnostics event. Off → no event metadata is emitted.
            if (JsonHelpers.GetBool(parameters, "memoryRecallVisibility", true))
            {
                var hits = outcome.InjectedHits
                    .Select(h => string.IsNullOrWhiteSpace(h.Title) ? $"#{h.Id}" : h.Title)
                    .ToArray();
                await AgentRuntimeTools.EmitAsync(state, context, new AgentRuntimeStreamEvent(
                    "memory_recall",
                    Reason: outcome.Reason,
                    RecallCount: outcome.InjectedHits.Count,
                    RecallHits: hits));
            }
        }
        catch (OperationCanceledException) when (state.CancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"memory recall injection failed runId={state.RunId} error={ex.GetType().Name}: {ex.Message}");
        }
    }

    /// <summary>
    /// T-708：记忆召回的查询词取「最后一条真实用户消息」—— 跳过回执（后台子 agent /
    /// 终端任务）、工具结果轮与压缩摘要。抽成 internal 供回归测试直接钉住。
    /// </summary>
    internal static string? FindLatestRealUserMessageText(List<AgentRuntimeChatMessage> conversation)
    {
        return conversation
            .Where(ContextCompression.IsRealUserTurn)
            .Select(m => m.Text)
            .LastOrDefault();
    }

    private static string CreateMemoryFingerprint(MemorySearchResult hit)
    {
        var payload = $"{hit.Scope}\u001f{hit.Title}\u001f{hit.Content}";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload)));
    }

    /// <summary>
    /// Tags of the transient blocks that <see cref="InjectTransientPrefix"/> and the
    /// recall pass append to the latest user message.
    /// </summary>
    private static readonly string[] InjectedBlockTags = { "memory-recall", "memory-update", "current_time" };

    /// <summary>
    /// Strips the transient blocks (<c>&lt;memory-recall&gt;</c>,
    /// <c>&lt;memory-update&gt;</c>, <c>&lt;current_time&gt;</c>) from a user message so
    /// recall searches the user's own words — the tags, the injected note list and the
    /// timestamp otherwise consume the refiner's variant budget (S-92). Position-agnostic:
    /// blocks are found by tag and removed wherever they sit (head or tail), since S-231
    /// moved them to the end while older in-memory messages still carry them in front.
    /// An unterminated block is dropped to the end of the text. Text without any block or
    /// angle bracket is returned verbatim (no trimming); once the stripping path is taken,
    /// surrounding whitespace is trimmed off the result.
    /// </summary>
    internal static string StripInjectedBlocks(string text)
    {
        if (string.IsNullOrEmpty(text) || text.IndexOf('<') < 0)
        {
            return text;
        }

        var result = text;
        foreach (var tag in InjectedBlockTags)
        {
            result = RemoveInjectedBlock(result, tag);
        }

        return result.Trim();
    }

    private static string RemoveInjectedBlock(string text, string tag)
    {
        var open = $"<{tag}>";
        var close = $"</{tag}>";

        while (true)
        {
            var start = text.IndexOf(open, StringComparison.Ordinal);
            if (start < 0)
            {
                return text;
            }

            var end = text.IndexOf(close, start, StringComparison.Ordinal);
            var removeEnd = end < 0 ? text.Length : end + close.Length;
            text = text.Remove(start, removeEnd - start);
        }
    }
}
