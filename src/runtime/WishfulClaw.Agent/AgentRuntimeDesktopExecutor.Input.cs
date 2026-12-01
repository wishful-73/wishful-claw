/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License");
 * Modified by the Wishful 心禅 team for Wishful Claw.
 */

using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// 桌面滚轮与等待：两个「无副作用」的输入动作。
///
/// 从 <c>AgentRuntimeDesktopExecutor.cs</c> 拆出来只为守 500 行门禁 ——
/// 它们自包含、不改任何状态，和 click/type 的校验逻辑没有交集。
/// </summary>
public static partial class AgentRuntimeDesktopExecutor
{
    private static async Task<RendererToolResult> ExecuteScrollAsync(
        JsonElement input,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var x = JsonHelpers.GetDoubleNullable(input, "x");
        var y = JsonHelpers.GetDoubleNullable(input, "y");
        var scrollX = JsonHelpers.GetDoubleNullable(input, "scrollX") ?? 0;
        var scrollY = JsonHelpers.GetDoubleNullable(input, "scrollY") ?? 0;

        if ((x.HasValue && !y.HasValue) || (!x.HasValue && y.HasValue))
        {
            return StringResult(EncodeError("DesktopScroll requires both x and y when specifying a scroll anchor."), true);
        }

        var response = await InvokeMainAsync(
            context, "desktop:input:scroll",
            CreateJsonObject(writer =>
            {
                if (x.HasValue) { writer.WriteNumber("x", x.Value); } else { writer.WriteNull("x"); }
                if (y.HasValue) { writer.WriteNumber("y", y.Value); } else { writer.WriteNull("y"); }
                writer.WriteNumber("scrollX", scrollX);
                writer.WriteNumber("scrollY", scrollY);
            }), cancellationToken);

        if (!JsonHelpers.GetBool(response, "success", false))
        {
            return StringResult(EncodeError(JsonHelpers.GetString(response, "error") ?? "Desktop scroll failed."), true);
        }

        var resultX = JsonHelpers.GetDoubleNullable(response, "x");
        var resultY = JsonHelpers.GetDoubleNullable(response, "y");
        var resultScrollX = JsonHelpers.GetDoubleNullable(response, "scrollX") ?? scrollX;
        var resultScrollY = JsonHelpers.GetDoubleNullable(response, "scrollY") ?? scrollY;
        return StringResult(EncodeJsonObject(writer =>
        {
            writer.WriteBoolean("success", true);
            WriteOptionalNumber(writer, "x", resultX);
            WriteOptionalNumber(writer, "y", resultY);
            writer.WriteNumber("scrollX", resultScrollX);
            writer.WriteNumber("scrollY", resultScrollY);
            writer.WriteString("message",
                resultX.HasValue && resultY.HasValue
                    ? $"Desktop scroll executed at ({resultX}, {resultY}) with delta ({resultScrollX}, {resultScrollY})."
                    : $"Desktop scroll executed with delta ({resultScrollX}, {resultScrollY}).");
        }));
    }

    private static async Task<RendererToolResult> ExecuteWaitAsync(
        JsonElement input, CancellationToken cancellationToken)
    {
        var delayMs = JsonHelpers.GetDoubleNullable(input, "delayMs") ?? 2_000;
        if (double.IsNaN(delayMs) || double.IsInfinity(delayMs) || delayMs < 0)
        {
            return StringResult(EncodeError("DesktopWait requires a non-negative numeric delayMs."), true);
        }

        var boundedDelayMs = (int)Math.Min(delayMs, 10_000);
        if (boundedDelayMs > 0)
        {
            await Task.Delay(boundedDelayMs, cancellationToken);
        }

        return StringResult(EncodeJsonObject(writer =>
        {
            writer.WriteBoolean("success", true);
            writer.WriteNumber("delayMs", boundedDelayMs);
            writer.WriteString("message", $"Desktop wait completed after {boundedDelayMs}ms.");
        }));
    }
}
