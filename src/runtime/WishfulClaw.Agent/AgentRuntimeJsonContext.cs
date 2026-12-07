using System.Text.Json;
using System.Text.Json.Serialization;
using WishfulClaw.Contracts;
using WishfulClaw.Agent.Modules.Git;
using WishfulClaw.Agent.Modules.Extensions;
using WishfulClaw.Agent.Modules.Channels;
using WishfulClaw.Agent.Modules.PluginAssets;
using WishfulClaw.Infrastructure.Storage;

namespace WishfulClaw.Agent;

/// <summary>
/// Source-generated JsonSerializerContext for AgentRuntime types.
/// </summary>
[JsonSourceGenerationOptions(
    GenerationMode = JsonSourceGenerationMode.Metadata,
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
// ImageVisionMemory：`{provider:model}` → 首次撞上「不吃图」的时刻。
// 这条不带属性会被 AOT 禁反射的 worker 直接抛 InvalidOperationException（见 tests/WishfulClaw.ImageVisionMemoryAotRegressionTests）。
[JsonSerializable(typeof(Dictionary<string, DateTimeOffset>))]
[JsonSerializable(typeof(GoalPlanItem))]
[JsonSerializable(typeof(List<GoalPlanItem>))]
[JsonSerializable(typeof(GoalToolGoal))]
[JsonSerializable(typeof(GoalToolProgress))]
[JsonSerializable(typeof(GoalToolResult))]
[JsonSerializable(typeof(GoalToolEvent))]
[JsonSerializable(typeof(List<GoalToolEvent>))]
[JsonSerializable(typeof(GoalToolPageResult))]
[JsonSerializable(typeof(GoalToolHistoryResult))]
[JsonSerializable(typeof(GoalActionResult))]
[JsonSerializable(typeof(GoalRunStateChanged))]
[JsonSerializable(typeof(GoalProgressErrorPayload))]
[JsonSerializable(typeof(AgentRuntimeReverseRequestEnvelope))]
[JsonSerializable(typeof(AgentRuntimeCompressionDeltaEnvelope))]
[JsonSerializable(typeof(AgentRuntimeReverseCancelEnvelope))]
[JsonSerializable(typeof(AgentRuntimeReverseResponseResult))]
[JsonSerializable(typeof(AgentRuntimeRunResult))]
[JsonSerializable(typeof(AgentRuntimeCancelResult))]
[JsonSerializable(typeof(AgentRuntimeStopResult))]
[JsonSerializable(typeof(AgentRuntimeAppendMessagesResult))]
[JsonSerializable(typeof(AgentRuntimeDrainResult))]
    [JsonSerializable(typeof(AgentRuntimeUpdatePermissionResult))]
[JsonSerializable(typeof(ClearSessionResult))]
[JsonSerializable(typeof(ProviderTestResult))]
[JsonSerializable(typeof(ProviderTestModelsResult))]
[JsonSerializable(typeof(ProviderModelInfo))]
[JsonSerializable(typeof(List<ProviderModelInfo>))]
[JsonSerializable(typeof(ProviderCompletionResult))]
[JsonSerializable(typeof(ProviderCompletionSettings))]
[JsonSerializable(typeof(ProviderCompletionSettingsResult))]
[JsonSerializable(typeof(ProviderCompletionToolCall))]
[JsonSerializable(typeof(List<ProviderCompletionToolCall>))]
[JsonSerializable(typeof(GlobalChannelSettings))]
[JsonSerializable(typeof(GlobalChannelSettingsResult))]
[JsonSerializable(typeof(SessionRestoreResponse))]
[JsonSerializable(typeof(SessionRestoreFailure))]
[JsonSerializable(typeof(GitExecResult))]
[JsonSerializable(typeof(GitStatusDetailedResult))]
[JsonSerializable(typeof(GitQueryResult))]
[JsonSerializable(typeof(GitCommitGraphItem))]
[JsonSerializable(typeof(List<GitCommitGraphItem>))]
[JsonSerializable(typeof(GitRepositorySummary))]
[JsonSerializable(typeof(List<GitRepositorySummary>))]
[JsonSerializable(typeof(NativeExtensionToolExecutionResult))]
[JsonSerializable(typeof(ContextCompressionResponse))]
[JsonSerializable(typeof(ContextCompressionResult))]
[JsonSerializable(typeof(GlobalBoardTaskChangedEvent))]
[JsonSerializable(typeof(GlobalBoardDispatchChangedEvent))]
// T-131 插件资产进度事件。放在这里而不是 Worker 的 context：
// 模块在 Agent 工程里，反向引用 Worker 会成环。
[JsonSerializable(typeof(PluginAssetProgressEvent))]
[JsonSerializable(typeof(List<JsonElement>))]
public sealed partial class AgentRuntimeJsonContext : JsonSerializerContext
{
}
