// 流事件出口（EmitAsync）。从 AgentRuntimeTools.cs 拆出来的。
//
// 拆的理由：EmitAsync 是**所有执行器打到前端的唯一出口**，它只读运行状态
// （SuppressTransportEvents / EventObserver / NextSeq）然后编码发包，与配额和取消
// 那套判据没有任何共享写入。边界最清晰，所以第一个搬。
//
// 用 partial：它要读主文件的 `ProtocolVersion` 常量。
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

public static partial class AgentRuntimeTools
{
    // ── Event emission ──

    internal static async Task EmitAsync(
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        params AgentRuntimeStreamEvent[] events)
    {
        if (events.Length == 0)
        {
            return;
        }

        // Sub-agent event interception: when SuppressTransportEvents is true,
        // events are routed to the EventObserver instead of the frontend.
        // This allows the SubAgentExecutor to capture child loop events.
        if (state.SuppressTransportEvents && state.EventObserver is not null)
        {
            foreach (var evt in events)
            {
                await state.EventObserver(evt);
            }
            return;
        }

        var envelope = new AgentRuntimeStreamEnvelope(
            ProtocolVersion,
            state.RunId,
            state.SessionId,
            state.NextSeq(),
            events);

        var messagePackEvent = AgentStreamMessagePackEmitter.Encode(envelope);
        await context.EmitMessagePackEventAsync(messagePackEvent.EventName, messagePackEvent.Payload);

        // Per-envelope DEBUG floods the console for high-throughput runs
        // (streaming deltas, goal sub-agent forwarding). Only slow or
        // unusually large envelopes are worth a trace line.
        if (messagePackEvent.Payload.Length > 64 * 1024)
        {
            WorkerLog.Debug(
                $"agent stream emitted runId={state.RunId} seq={envelope.Seq} " +
                $"events={events.Length} bytes={messagePackEvent.Payload.Length}");
        }
    }
}
