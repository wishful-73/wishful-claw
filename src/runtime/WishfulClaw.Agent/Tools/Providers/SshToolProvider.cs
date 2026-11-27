using WishfulClaw.Agent.Tools;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent.Tools.Providers;

/// <summary>
/// Registers SSH-related tool definitions.
/// Execution: ToolDispatchRouter → AgentRuntimeSshToolExecutor (reverse-request to main process).
/// </summary>
public sealed class SshToolProvider : IToolProvider
{
    public string Category => "ssh";

    public void RegisterTools(ToolRegistry registry)
    {
        registry.Register(new ToolDefinitionPlaceholder(
            "SshListConnections",
            "List saved SSH connections. Each entry has: id, group_id, name, host, port, username, "
            + "auth_type (`password` / `privateKey` / `agent`), private_key_path, startup_command, "
            + "default_directory, has_password, has_passphrase. "
            + "Use `auth_type` + `has_password` to tell whether a connection can connect without a "
            + "typed secret, `private_key_path` to see which key it uses, and "
            + "`startup_command` / `default_directory` to know where commands will land. "
            + "The `id` value is the sshConnectionId parameter of the Bash tool for remote execution.",
            ToolSchemaBuilder.Object(),
            visibleScopes: ToolVisibilityScopes.WorkRunsOnly));
    }
}
