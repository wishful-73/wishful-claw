using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.SshConnectionMetaRegressionTests;

/// <summary>
/// T-299 回归：`SshListConnections` 的字段错位。
///
/// 现场：工具输出每一条都长这样 —— `{"id":"…","name":"","host":"","port":22,
/// "username":"","authType":""}`，`authType` 永远是空串。
///
/// 根因不是「取错了一个字段」，是**跨层命名对不上而兜底把错吸收了**：
/// sidecar 按渲染层的约定回 snake_case（`auth_type`），C# 按自己的习惯读 camelCase，
/// `JsonHelpers.GetString` 走 `JsonElement.TryGetProperty`（序数、大小写敏感），
/// 读不到就 `?? ""`。全程不抛异常、不进日志 —— 所以这条 bug 只能靠断言钉，
/// 看代码是看不出来的。
///
/// 另一半是摘要被截成六个字段，`private_key_path` / `startup_command` /
/// `default_directory` / `group_id` 全丢，agent 分不清哪条能免密、进去该 cd 到哪。
/// </summary>
internal static class Program
{
    private static int _passed;

    public static int Main()
    {
        try
        {
            RunSidecarShapeSuite();
            RunCamelCaseMismatchSuite();
            RunAuthTypeValueSuite();
            RunRebuildOutputSuite();
            RunDegenerateInputSuite();

            Console.WriteLine($"SshConnectionMeta regression checks passed: {_passed}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"SshConnectionMeta regression test failed: {ex}");
            return 1;
        }
    }

    // ── sidecar 真实形态（snake_case，20 个字段，含明文） ─────────────────────

    private static void RunSidecarShapeSuite()
    {
        // 逐字段照抄 `ssh-handlers.ts` 的 `toMeta` 返回结构，一个不多一个不少。
        const string sidecar = """
            [{
              "id": "a38866f8-1111-2222-3333-444455556666",
              "group_id": "grp-7",
              "name": "生产机",
              "host": "10.0.0.7",
              "port": 2222,
              "username": "deploy",
              "auth_type": "privateKey",
              "private_key_path": "C:\\Users\\me\\.ssh\\id_ed25519",
              "startup_command": "cd /srv/app",
              "default_directory": "/srv/app",
              "proxy_jump": null,
              "keep_alive_interval": 30,
              "sort_order": 3,
              "last_connected_at": "2026-11-01T10:00:00.000Z",
              "created_at": "2026-10-01T10:00:00.000Z",
              "updated_at": "2026-11-01T10:00:00.000Z",
              "has_password": false,
              "has_passphrase": true,
              "password": "should-never-reach-the-model",
              "passphrase": "also-secret"
            }]
            """;

        var connections = Parse(sidecar);

        AssertEqual(1, connections.Count, "一条连接解析成一条摘要");
        var c = connections[0];
        AssertEqual("a38866f8-1111-2222-3333-444455556666", c.Id, "id");
        AssertEqual("grp-7", c.GroupId, "group_id 从 snake_case 读到");
        AssertEqual("生产机", c.Name, "name 中文不乱码");
        AssertEqual("10.0.0.7", c.Host, "host");
        AssertEqual(2222, c.Port, "非 22 端口原样保留");
        AssertEqual("deploy", c.Username, "username");
        AssertEqual("privateKey", c.AuthType, "auth_type 从 snake_case 读到 —— 这就是本单的核心");
        AssertEqual("C:\\Users\\me\\.ssh\\id_ed25519", c.PrivateKeyPath, "private_key_path 不再丢");
        AssertEqual("cd /srv/app", c.StartupCommand, "startup_command 不再丢");
        AssertEqual("/srv/app", c.DefaultDirectory, "default_directory 不再丢");
        AssertFalse(c.HasPassword, "has_password 为 false 时不许兜成 true");
        AssertTrue(c.HasPassphrase, "has_passphrase 为 true");
    }

    // ── 错位本身：camelCase 就是读不到，不许「兼容双读」 ──────────────────────

    private static void RunCamelCaseMismatchSuite()
    {
        // 老 bug 的形态（C# 以前以为的形状）。断言它读出来是空串 ——
        // 这不是「没修好」，这是钉住「错位必须显式发生」：
        // 谁要是哪天心血来潮加了 camelCase 双读，这条会红，逼他解释为什么要猜。
        const string camel = """[{"id":"x","name":"n","host":"h","port":22,"username":"u","authType":"privateKey"}]""";
        var connections = Parse(camel);

        AssertEqual(1, connections.Count, "camelCase 响应仍解析出一条");
        AssertEqual(string.Empty, connections[0].AuthType, "camelCase 的 authType 读不到 auth_type —— 错位就该是空的");
    }

    // ── 值域透传：三条一起验，防止「写死默认值」 ─────────────────────────────

    private static void RunAuthTypeValueSuite()
    {
        // 只验一条等于没验：可能只是把默认值写死了。三条不同 auth_type + 各自
        // has_password，必须各回各的。
        const string mixed = """
            [
              {"id":"1","auth_type":"password","has_password":true},
              {"id":"2","auth_type":"privateKey","has_password":false},
              {"id":"3","auth_type":"agent","has_password":false}
            ]
            """;

        var connections = Parse(mixed);

        AssertEqual(3, connections.Count, "三条连接都解析出来");
        AssertEqual("password", connections[0].AuthType, "password 原样");
        AssertTrue(connections[0].HasPassword, "password 那条 has_password 为 true");
        AssertEqual("privateKey", connections[1].AuthType, "privateKey 原样");
        AssertFalse(connections[1].HasPassword, "privateKey 那条 has_password 为 false");
        AssertEqual("agent", connections[2].AuthType, "agent 不被兜成 password");
        AssertFalse(connections[2].HasPassword, "agent 那条 has_password 为 false");
    }

    // ── 重建输出：12 个键、snake_case、无明文 ────────────────────────────────

    private static void RunRebuildOutputSuite()
    {
        const string sidecar = """
            [{
              "id": "id-1", "group_id": "grp", "name": "n", "host": "h", "port": 22,
              "username": "u", "auth_type": "password", "private_key_path": "",
              "startup_command": "cd /x", "default_directory": "/x",
              "has_password": true, "has_passphrase": false,
              "password": "secret-should-not-leak", "passphrase": "secret2"
            }]
            """;

        var output = AgentRuntimeSshToolExecutor.BuildConnectionListOutput(Parse(sidecar));
        using var document = JsonDocument.Parse(output);
        var root = document.RootElement;

        AssertTrue(root.TryGetProperty("connections", out var list), "输出带 connections 数组");
        AssertEqual(1, list.GetArrayLength(), "数组里有一条");
        var entry = list[0];

        AssertEqual("id-1", entry.GetProperty("id").GetString(), "id 键名 snake（本来就单段）");
        AssertEqual("grp", entry.GetProperty("group_id").GetString(), "group_id 输出");
        AssertEqual("cd /x", entry.GetProperty("startup_command").GetString(), "startup_command 输出");
        AssertEqual("/x", entry.GetProperty("default_directory").GetString(), "default_directory 输出");
        AssertEqual("password", entry.GetProperty("auth_type").GetString(), "auth_type 输出");
        AssertTrue(entry.GetProperty("has_password").GetBoolean(), "has_password 输出为布尔");

        // 明文一律不许进工具输出：模型没有理由拿到用户密码。
        AssertFalse(entry.TryGetProperty("password", out _), "输出里没有 password");
        AssertFalse(entry.TryGetProperty("passphrase", out _), "输出里没有 passphrase");

        // 键名不许再出现 camelCase 形态 —— 那是本单的病灶。
        AssertFalse(entry.TryGetProperty("authType", out _), "输出里没有 authType（camelCase）");
        AssertFalse(entry.TryGetProperty("privateKeyPath", out _), "输出里没有 privateKeyPath（camelCase）");

        AssertTrue(root.TryGetProperty("hint", out var hint), "输出带 hint");
        AssertTrue(hint.GetString()!.Contains("sshConnectionId", StringComparison.Ordinal), "hint 指向 sshConnectionId");
    }

    // ── 退化输入 ────────────────────────────────────────────────────────────

    private static void RunDegenerateInputSuite()
    {
        AssertEqual(0, Parse("[]").Count, "空数组解析为空");
        AssertEqual(0, Parse("null").Count, "null 解析为空");
        AssertEqual(0, Parse("{}").Count, "对象（不是数组）解析为空");

        // 缺 port：要落到 22，不能是 0（0 会让 agent 以为要连 0 端口）。
        var noPort = Parse("""[{"id":"x"}]""");
        AssertEqual(22, noPort[0].Port, "缺 port 落到 22");
        AssertEqual(string.Empty, noPort[0].Host, "缺 host 落到空串");
        AssertEqual(string.Empty, noPort[0].AuthType, "缺 auth_type 落到空串");

        // 那条 10 月的历史空记录（name/host 都是空串）必须照样返回：
        // 用户的数据，不许因为「看着像噪声」就被吞掉。
        var blanks = Parse("""[{"id":"old-1","name":"","host":"","port":22,"username":"","auth_type":""}]""");
        AssertEqual(1, blanks.Count, "空的 name/host 记录照样返回");
        AssertEqual("old-1", blanks[0].Id, "空记录的 id 还在");
        AssertEqual(22, blanks[0].Port, "空记录的 port 保持真实值");
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private static List<AgentRuntimeSshToolExecutor.SshConnectionSummary> Parse(string json)
    {
        using var document = JsonDocument.Parse(json);
        return AgentRuntimeSshToolExecutor.ParseConnectionList(document.RootElement);
    }

    private static void AssertTrue(bool value, string what)
    {
        if (!value)
        {
            throw new InvalidOperationException($"expected true: {what}");
        }

        _passed++;
    }

    private static void AssertFalse(bool value, string what) => AssertTrue(!value, what);

    private static void AssertEqual(string? expected, string? actual, string what)
    {
        if (!string.Equals(expected, actual, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"{what}\n  expected: <{expected}>\n  actual:   <{actual}>");
        }

        _passed++;
    }

    private static void AssertEqual(int expected, int actual, string what)
    {
        if (expected != actual)
        {
            throw new InvalidOperationException($"{what}\n  expected: {expected}\n  actual:   {actual}");
        }

        _passed++;
    }
}
