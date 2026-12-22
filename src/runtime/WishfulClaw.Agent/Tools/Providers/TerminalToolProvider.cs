using System.Text.Json;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent.Tools.Providers;

/// <summary>
/// Registers the Terminal tool: run a long-lived process inside the bottom terminal panel, read its
/// accumulated output, and stop it.
///
/// Execution: ToolDispatchRouter → AgentRuntimeTerminalExecutor (reverse-request to main process),
/// which drives the very same C# ConPTY session manager the user's own terminals use (T-632 removed
/// the old Node backend) — so the agent's process is a real, visible PTY in the dock, not a
/// hidden pipe.
/// </summary>
public sealed class TerminalToolProvider : IToolProvider
{
    private const string Description =
        "Run a LONG-LIVED process inside the user's bottom terminal panel and keep control of it, or read / stop one already there.\n"
        + "Use it for servers and watchers that must outlive a single call — a dev server, a file watcher, a log stream, a REPL you want to poke at — because the terminal stays alive between turns and the user can watch it, read it, and type into it.\n"
        + "Do NOT use it for ordinary commands whose output and exit code you need in this turn: use Bash. Bash runs the command, waits, and hands back stdout/stderr/exit code; Terminal only writes something and returns the first output, so a short command leaves you with a terminal to clean up and nothing else.\n"
        + "\n"
        + "The terminal is a real interactive shell and your command is typed into it, so the output carries the prompt and the command line the same way a hand-typed one would, and the user can take the tab over. If the user presses Ctrl+C the command stops while the shell stays alive: a read then shows `^C` and a fresh prompt.\n"
        + "\n"
        + "Actions:\n"
        + "- write: type a command into a terminal and return the first output (prompt and echoed command included) plus its terminalId. Pass `terminalId` to type into an existing tab; leave it out to get a new tab. Nothing is guessed about what that tab was doing — if something is still running there, the shell queues your line behind it, and if the tab is gone you get an error instead of a silent new tab. `start` is accepted as an alias.\n"
        + "- read: fetch what the terminal printed SINCE THE PREVIOUS READ, for a terminalId you got from write — the first read picks up right after the `tail` write already returned. Output is bounded (about the last 12000 characters) and is a text projection — no colours, no cursor moves. Empty text means nothing new, which is normal on a quiet terminal.\n"
        + "- list: enumerate terminal sessions as summaries (terminalId, title, owner, status, cwd) — no output buffer, so it is always cheap. By default only this session's tabs; pass `all: true` for every session. Use this whenever you need to find a terminal you did not just create: a tab from an earlier session, one the user opened themselves, or one whose terminalId you lost after a context compaction.\n"
        + "- get: read one session's current state by terminalId (title, owner, status, cwd, exitCode). Read-only, sends no input. Use it to confirm a terminal still exists before acting on it.\n"
        + "- show: reveal the bottom terminal panel so the user can watch. Use this when the user asks to see what a terminal is doing (\"let me see\", \"open it for me\") — or the first time they seem not to know the panel exists. It opens the panel and selects `terminalId` if given; it starts nothing and changes no process state. Do NOT call it on every write: the panel is deliberately not auto-opened, and calling this per command reproduces exactly the attention-stealing that was removed.\n"
        + "- stop: kill a terminal's process and close its tab. The result reports `owner`, so you can see whether you just closed your own tab or one the user was working in — check with `list` first when you are not sure.\n"
        + "- watch: register a ONE-SHOT completion receipt for a terminalId and return immediately — this turn can end normally. When the watched task ends you will be woken with a terminal task receipt (terminalId, title, reason, exitCode, tail). `until` is required: `exit` fires when the shell process exits, `idle` fires after `idleMs` (default 3000) of no output while the process is still alive. Do NOT sleep and poll with read/get while waiting; use watch when you want to wait for a long-running task.\n"
        + "\n"
        + "Always LOCAL, even in an SSH project: this tool never runs on the remote host. It also does not inherit Bash's environment setup — it starts from the app's own environment plus the shell configured in Settings → Terminal & SSH, so a command that works under Bash may need its environment spelled out here.";

    public string Category => "shell";

    public void RegisterTools(ToolRegistry registry)
    {
        registry.Register(new ToolDefinitionPlaceholder(
            "Terminal",
            Description,
            ToolSchemaBuilder.Object(
                new Dictionary<string, JsonElement>
                {
                    ["action"] = ToolSchemaBuilder.String(
                        "Required. 'write' types a command into a terminal (pass terminalId to reuse a tab, omit it for a new one), 'read' fetches a terminal's output since your last read, 'list' enumerates sessions, 'get' reads one session's state, 'stop' kills it, 'show' opens the bottom terminal panel for the user, 'watch' registers a one-shot completion receipt for a terminal and returns immediately.",
                        ["write", "read", "list", "get", "stop", "show", "watch", "start"]),
                    ["command"] = ToolSchemaBuilder.String(
                        "For 'write'. The command line to run, e.g. 'npm run dev'. Required when action is 'write'."),
                    ["terminalId"] = ToolSchemaBuilder.String(
                        "For 'read', 'get', 'stop', 'show' and 'watch'; for 'write' it is optional and means 'type into this tab instead of opening a new one'. The terminalId from an earlier 'write' or from a 'list' entry."),
                    ["until"] = ToolSchemaBuilder.String(
                        "For 'watch', required. 'exit' fires when the shell process exits; 'idle' fires after idleMs of no output while the process is still alive.",
                        ["exit", "idle"]),
                    ["idleMs"] = ToolSchemaBuilder.Integer(
                        "For 'watch' with until 'idle'. Quiet window in milliseconds before firing (200-600000, default 3000)."),
                    ["all"] = ToolSchemaBuilder.Boolean(
                        "For 'list'. True lists sessions from every session id; default lists only this conversation's tabs."),
                    ["cwd"] = ToolSchemaBuilder.String(
                        "For 'write'. Working directory. Defaults to the session's working folder."),
                    ["shell"] = ToolSchemaBuilder.String(
                        "For 'write'. Shell executable to launch. Defaults to the shell from Settings → Terminal & SSH."),
                    ["env"] = ToolSchemaBuilder.Object(
                        description: "For 'write'. Extra environment variables as a flat string-to-string object, merged over the app environment."),
                    ["title"] = ToolSchemaBuilder.String(
                        "For 'write'. Title for the terminal's tab. Defaults to 'Agent: ' plus the start of the command.")
                },
                ["action"]),
            visibleScopes: ToolVisibilityScopes.HumanAttended,
            excludedScopes: ToolVisibilityScopes.NoHumanToAnswer,
            isCore: true));
    }
}
