/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Buffers;
using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// SSH tool executor that routes Bash/Shell commands to a remote SSH server
/// via the Main process's connection manager (ssh:exec IPC).
///
/// Only Bash/Shell remote execution is supported — no remote file operations
/// (Read/Write/Edit/LS/Glob/Grep). The Main process maintains persistent SSH
/// connections via ssh2, so each call reuses the long-lived connection and
/// returns structured {stdout, stderr, exitCode} without interactive PTY.
///
/// Ported from WishfulClaw AgentRuntimeSshToolExecutor (simplified).
/// </summary>
public static class AgentRuntimeSshToolExecutor
{
    private const int ShellDefaultTimeoutMs = 600_000;   // 10 min
    private const int ShellMaxTimeoutMs = 3_600_000;      // 1 hour
    private const int ShellMaxOutputChars = 12_000;

    private static readonly HashSet<string> SshToolNames = new(StringComparer.Ordinal)
    {
        "Bash", "Shell", "ShellExec"
    };

    private static readonly HashSet<string> SshInfoToolNames = new(StringComparer.Ordinal)
    {
        "SshListConnections"
    };

    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    // ── Detection ──

    /// <summary>
    /// Checks if the tool name is one that can be routed to SSH.
    /// </summary>
    public static bool IsSshCapableTool(string toolName)
    {
        return SshToolNames.Contains(toolName);
    }

    /// <summary>
    /// Checks if the tool name is an SSH info tool (e.g. list connections).
    /// </summary>
    public static bool IsSshInfoTool(string toolName)
    {
        return SshInfoToolNames.Contains(toolName);
    }

    /// <summary>
    /// Determines whether a tool call should be routed to SSH.
    /// True when the tool is SSH-capable AND an sshConnectionId is present
    /// (either in the tool input or in the run-level parameters).
    /// </summary>
    public static bool ShouldRouteToSsh(string toolName, JsonElement toolInput, JsonElement runParameters)
    {
        if (!IsSshCapableTool(toolName))
            return false;

        // Agent can force local execution by passing local: true
        if (JsonHelpers.GetBool(toolInput, "local", false))
            return false;

        // Check tool input first (Agent explicitly passes sshConnectionId)
        var connId = JsonHelpers.GetString(toolInput, "sshConnectionId");
        if (!string.IsNullOrWhiteSpace(connId))
            return true;

        // Check run-level parameters (project/session-level SSH binding)
        connId = JsonHelpers.GetString(runParameters, "sshConnectionId");
        return !string.IsNullOrWhiteSpace(connId);
    }

    // ── Execution ──

    /// <summary>
    /// Executes a Bash/Shell command on a remote SSH server.
    /// Routes through Main process via ssh:exec reverse-request.
    /// </summary>
    public static async Task<(string Output, bool IsError)> ExecuteAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var input = call.Input;
        var command = JsonHelpers.GetString(input, "command");
        if (string.IsNullOrWhiteSpace(command))
        {
            return (EncodeError("Missing 'command' field"), true);
        }

        // Resolve connection ID: tool input takes priority, then run parameters
        var connectionId = JsonHelpers.GetString(input, "sshConnectionId")
            ?? JsonHelpers.GetString(runParameters, "sshConnectionId");
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return (EncodeError("No SSH connection specified. Pass sshConnectionId in the tool call or bind a connection at the project level."), true);
        }

        // T-302 裁定 1：`sshConnectionId` 一旦存在，`cwd` 的解释权全部归远端。
        // 以前这里在 `input.cwd` 为空时退回 `runParameters.workingFolder`（**本地**项目
        // 目录），再拼成 `cd D:\claw\wishful-work && <command>` 发到远端 —— 远端根本没有
        // 这个路径，`cd` 失败，而 `&&` 又让整条命令短路，连用户的命令都不执行。
        //
        // 现在只透传 `input.cwd`（若无则不传），`cd` 的拼接改由 sidecar 的 `ssh:exec`
        // 收口：它能读到连接的 `defaultDirectory`，C# 这边读不到（T-299 的压缩丢了它）。
        var cwd = JsonHelpers.GetString(input, "cwd")?.Trim();

        var timeoutMs = Math.Clamp(
            JsonHelpers.GetInt(input, "timeout", ShellDefaultTimeoutMs),
            1,
            ShellMaxTimeoutMs);

        var startedAt = Stopwatch.GetTimestamp();

        WorkerLog.Debug(
            $"agent ssh exec start tool={call.Name} connectionId={MaskId(connectionId)} " +
            $"commandLen={command.Length} timeoutMs={timeoutMs}");

        // Build request for Main process ssh:exec
        var request = CreateJsonObject(writer =>
        {
            writer.WriteString("connectionId", connectionId);
            writer.WriteString("command", command);
            writer.WriteNumber("timeoutMs", timeoutMs);
            // execId lets the frontend correlate real-time output chunks
            // (ssh:exec-output events) with this specific tool call.
            writer.WriteString("execId", call.Id);
            // 只有调用方真的给了才写：空串会让 sidecar 以为"显式要求落根目录"。
            if (!string.IsNullOrWhiteSpace(cwd))
            {
                writer.WriteString("cwd", cwd);
            }
        });

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "ssh:exec", request, cancellationToken);
        }
        catch (Exception ex)
        {
            var elapsedMs = ElapsedMs(startedAt);
            WorkerLog.Warn(
                $"agent ssh exec failed tool={call.Name} connectionId={MaskId(connectionId)} " +
                $"elapsedMs={elapsedMs} error={ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"SSH exec failed: {ex.Message}"), true);
        }

        var elapsedMsTotal = ElapsedMs(startedAt);
        var success = JsonHelpers.GetBool(response, "success", false);
        var exitCode = JsonHelpers.GetInt(response, "exitCode", -1);
        var stdout = JsonHelpers.GetString(response, "stdout") ?? string.Empty;
        var stderr = JsonHelpers.GetString(response, "stderr") ?? string.Empty;
        var error = JsonHelpers.GetString(response, "error");

        WorkerLog.Debug(
            $"agent ssh exec done tool={call.Name} connectionId={MaskId(connectionId)} " +
            $"exitCode={exitCode} success={success} elapsedMs={elapsedMsTotal} " +
            $"stdoutLen={stdout.Length} stderrLen={stderr.Length}");

        // Build structured output
        var displayCwd = string.IsNullOrWhiteSpace(cwd) ? "~" : cwd;
        var output = EncodeJsonObject(writer =>
        {
            writer.WriteNumber("exitCode", exitCode);
            writer.WriteString("stdout", Truncate(stdout, ShellMaxOutputChars));
            writer.WriteString("stderr", Truncate(stderr, ShellMaxOutputChars));
            writer.WriteString("cwd", displayCwd);
            writer.WriteString("command", command);
            writer.WriteNumber("totalMs", elapsedMsTotal);
            writer.WriteString("executionEngine", "ssh");
            if (!string.IsNullOrEmpty(error))
            {
                writer.WriteString("error", error);
            }
        });

        // Error if exit code is non-zero and no stdout/stderr
        var isError = !success || (exitCode != 0 && string.IsNullOrWhiteSpace(stdout) && string.IsNullOrWhiteSpace(stderr));
        return (output, isError);
    }

    // ── SSH Info Tools ──

    /// <summary>
    /// Lists all available SSH connections by reverse-requesting the Main process.
    /// Returns a JSON array of connection metadata. Field names are **snake_case**
    /// (T-299) — the sidecar's `ssh:connection:list` and the renderer's
    /// `SshConnectionRow` both use that convention, and a mismatch here fails
    /// silently: `JsonElement.TryGetProperty` is case-sensitive and every read is
    /// `?? ""`, so nothing throws and nothing logs.
    /// </summary>
    public static async Task<(string Output, bool IsError)> ExecuteListConnectionsAsync(
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        WorkerLog.Debug("agent ssh list-connections start");

        JsonElement response;
        try
        {
            // SshListConnections takes no parameters — send an empty JSON object
            var emptyRequest = CreateJsonObject(writer => { });
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "ssh:connection:list", emptyRequest, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent ssh list-connections failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to list SSH connections: {ex.Message}"), true);
        }

        // Build a compact summary for the Agent
        var connections = ParseConnectionList(response);

        WorkerLog.Debug($"agent ssh list-connections done count={connections.Count}");

        if (connections.Count == 0)
        {
            return (EncodeJsonObject(writer =>
            {
                writer.WriteString("message", "No SSH connections configured. Ask the user to set up SSH connections in Settings > SSH.");
                writer.WriteStartArray("connections");
                writer.WriteEndArray();
            }), false);
        }

        return (BuildConnectionListOutput(connections), false);
    }

    /// <summary>
    /// 把 `ssh:connection:list` 的原始响应解析成摘要（T-299）。
    ///
    /// 字段名一律 snake_case —— sidecar 的 `toMeta` 就是这套命名（`ssh-handlers.ts` 里
    /// 写着 `Returns snake_case fields to match SshConnectionRow / rowToConnection`），
    /// 渲染层读的也是 `row.auth_type`。C# 这边以前按自己的习惯写成 camelCase，
    /// 而 `JsonHelpers.GetString` 走 `JsonElement.TryGetProperty`（序数、大小写敏感），
    /// 读不到就 `?? ""` 兜住 —— 错位永远静默：不抛异常、不进日志、永远是空串。
    ///
    /// 抽成 internal 静态方法是为了能单测：这条链路的错位**没有任何运行时信号**，
    /// 只能靠断言钉住「snake_case 读得到 / camelCase 读不到」。
    /// </summary>
    internal static List<SshConnectionSummary> ParseConnectionList(JsonElement response)
    {
        var connections = new List<SshConnectionSummary>();
        if (response.ValueKind != JsonValueKind.Array)
        {
            return connections;
        }

        foreach (var conn in response.EnumerateArray())
        {
            connections.Add(new SshConnectionSummary(
                Id: JsonHelpers.GetString(conn, "id") ?? "",
                GroupId: JsonHelpers.GetString(conn, "group_id") ?? "",
                Name: JsonHelpers.GetString(conn, "name") ?? "",
                Host: JsonHelpers.GetString(conn, "host") ?? "",
                Port: JsonHelpers.GetInt(conn, "port", 22),
                Username: JsonHelpers.GetString(conn, "username") ?? "",
                AuthType: JsonHelpers.GetString(conn, "auth_type") ?? "",
                PrivateKeyPath: JsonHelpers.GetString(conn, "private_key_path") ?? "",
                StartupCommand: JsonHelpers.GetString(conn, "startup_command") ?? "",
                DefaultDirectory: JsonHelpers.GetString(conn, "default_directory") ?? "",
                // has_* 是布尔摘要，agent 靠它判断「这条能免密吗」，且不泄密。
                HasPassword: JsonHelpers.GetBool(conn, "has_password", false),
                HasPassphrase: JsonHelpers.GetBool(conn, "has_passphrase", false)));
        }

        return connections;
    }

    /// <summary>
    /// 把摘要重建成工具输出（T-299）。键名与 sidecar 的 `ssh:connection:list` 一致
    /// （snake_case），这样 agent 在工具输入里看到的名字和内部契约不会打架。
    ///
    /// **明文 `password` / `passphrase` 不在这里出现** —— sidecar 会回传，但那是给设置面板
    /// 回填编辑框用的；工具输出没有理由把秘密递给模型。
    /// </summary>
    internal static string BuildConnectionListOutput(IReadOnlyList<SshConnectionSummary> connections)
    {
        return EncodeJsonObject(writer =>
        {
            writer.WriteStartArray("connections");
            foreach (var c in connections)
            {
                writer.WriteStartObject();
                writer.WriteString("id", c.Id);
                writer.WriteString("group_id", c.GroupId);
                writer.WriteString("name", c.Name);
                writer.WriteString("host", c.Host);
                writer.WriteNumber("port", c.Port);
                writer.WriteString("username", c.Username);
                writer.WriteString("auth_type", c.AuthType);
                writer.WriteString("private_key_path", c.PrivateKeyPath);
                writer.WriteString("startup_command", c.StartupCommand);
                writer.WriteString("default_directory", c.DefaultDirectory);
                writer.WriteBoolean("has_password", c.HasPassword);
                writer.WriteBoolean("has_passphrase", c.HasPassphrase);
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
            writer.WriteString("hint", "Use the 'id' value as the sshConnectionId parameter in the Bash tool to execute commands on the remote server.");
        });
    }

    /// <summary>
    /// 一条 SSH 连接的摘要（T-299）。
    ///
    /// 为什么是 12 个字段而不是原来的 6 个：旧摘要按「agent 只需要知道有哪几条连接」截的，
    /// 但实际决策要的就是被截掉的那些 —— 「这条能免密吗」（`auth_type` + `has_password`）、
    /// 「密钥在哪」（`private_key_path`）、「进去先 cd 到哪」（`startup_command` /
    /// `default_directory`）。装不下这些，agent 只能猜。
    ///
    /// 明文 `password` / `passphrase` **不在**摘要里（sidecar 会回传，这里不读不退）：
    /// 渲染层的设置面板靠它们回填编辑框，那是另一条通道；收紧它是单独一单的事。
    /// </summary>
    internal sealed record SshConnectionSummary(
        string Id,
        string GroupId,
        string Name,
        string Host,
        int Port,
        string Username,
        string AuthType,
        string PrivateKeyPath,
        string StartupCommand,
        string DefaultDirectory,
        bool HasPassword,
        bool HasPassphrase);

    // ── Helpers ──

    private static string EncodeError(string message)
    {
        return EncodeJsonObject(writer => writer.WriteString("error", message));
    }

    private static string EncodeJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writeProperties(writer);
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static JsonElement CreateJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writeProperties(writer);
            writer.WriteEndObject();
        }
        using var document = JsonDocument.Parse(buffer.WrittenMemory);
        return document.RootElement.Clone();
    }

    /// <summary>
    /// Shell-quote a path for use in "cd {path} && command".
    /// Uses single quotes, escaping any embedded single quotes.
    /// </summary>
    private static string ShellQuote(string value)
    {
        if (string.IsNullOrEmpty(value))
            return "''";

        // If it's a simple path without special chars, no quoting needed
        if (value.All(c => char.IsLetterOrDigit(c) || c is '/' or '_' or '-' or '.' or '~'))
            return value;

        return "'" + value.Replace("'", "'\\''") + "'";
    }

    private static string Truncate(string value, int maxChars)
    {
        if (string.IsNullOrEmpty(value) || value.Length <= maxChars)
            return value;
        return value[..maxChars] + "\n[output truncated at " + maxChars + " chars]";
    }

    private static string MaskId(string? id)
    {
        if (string.IsNullOrEmpty(id))
            return "(none)";
        if (id.Length <= 8)
            return id[..4] + "****";
        return id[..4] + "****" + id[^4..];
    }

    private static long ElapsedMs(long startedAt)
    {
        return (long)Math.Round(Stopwatch.GetElapsedTime(startedAt).TotalMilliseconds);
    }
}
