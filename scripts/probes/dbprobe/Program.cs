using Microsoft.Data.Sqlite;
using System.Text;
using System.Text.Json;

// What actually occupies the `meta` column of the messages table.
var dbPath = args.Length > 0
    ? args[0]
    : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".wishful-claw", "index.db");

Console.WriteLine($"db: {dbPath}  ({new FileInfo(dbPath).Length / 1048576.0:F1} MB)");
Console.WriteLine();

var csb = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly };
using var conn = new SqliteConnection(csb.ToString());
conn.Open();

void Q(string label, string sql)
{
    Console.WriteLine($"### {label}");
    using var cmd = conn.CreateCommand();
    cmd.CommandText = sql;
    using var r = cmd.ExecuteReader();
    while (r.Read())
    {
        var sb = new StringBuilder("  ");
        for (var i = 0; i < r.FieldCount; i++)
        {
            sb.Append(r.GetName(i)).Append(" = ");
            sb.Append(r.IsDBNull(i) ? "NULL" : Convert.ToString(r.GetValue(i)));
            sb.Append("   ");
        }
        Console.WriteLine(sb.ToString().TrimEnd());
    }
    Console.WriteLine();
}

Q("totals", """
    SELECT
      (SELECT COUNT(*) FROM messages)             AS msg_count,
      (SELECT COUNT(*) FROM sessions)             AS sessions,
      (SELECT SUM(LENGTH(meta)) FROM messages)    AS meta_bytes,
      (SELECT SUM(LENGTH(content)) FROM messages) AS content_bytes
    """);

// Per-key byte accounting across all live metas.
var byKey = new Dictionary<string, long>();
long parsed = 0, failed = 0, totalMeta = 0;

using (var cmd = conn.CreateCommand())
{
    cmd.CommandText = "SELECT meta FROM messages WHERE meta IS NOT NULL AND LENGTH(meta) > 0";
    using var r = cmd.ExecuteReader();
    while (r.Read())
    {
        var meta = r.GetString(0);
        totalMeta += meta.Length;
        parsed++;
        try
        {
            using var doc = JsonDocument.Parse(meta);
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                var bytes = prop.Value.GetRawText().Length;
                byKey.TryGetValue(prop.Name, out var acc);
                byKey[prop.Name] = acc + bytes;
            }
        }
        catch { failed++; }
    }
}

Console.WriteLine($"### meta field breakdown  (parsed={parsed:N0}  failed={failed:N0}  total={totalMeta:N0} chars = {totalMeta / 1048576.0:F1} MB)");
foreach (var kv in byKey.OrderByDescending(k => k.Value))
{
    var pct = totalMeta == 0 ? 0 : kv.Value * 100.0 / totalMeta;
    Console.WriteLine($"  {kv.Key,-20} {kv.Value,12:N0} chars  {kv.Value / 1048576.0,8:F1} MB  {pct,5:F1}%");
}
Console.WriteLine();

Q("messages still carrying base64 image payload", """
    SELECT COUNT(*) AS cnt, SUM(LENGTH(meta)) AS bytes
    FROM messages WHERE meta LIKE '%"type":"base64"%'
    """);

Q("sessions ranked by meta bytes", """
    SELECT s.id, substr(s.title,1,42) AS title,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS msgs,
      (SELECT SUM(LENGTH(m.meta)) FROM messages m WHERE m.session_id = s.id) AS meta_bytes
    FROM sessions s
    ORDER BY meta_bytes DESC LIMIT 8
    """);

Q("turn shape of the biggest session (5 turns = what the UI loads first)", """
    WITH biggest AS (SELECT '4n_xBR24HcNwwkcAcl4u1' AS sid)
    SELECT
      (SELECT COUNT(*) FROM messages m, biggest b WHERE m.session_id=b.sid AND m.role='user')   AS user_turns,
      (SELECT COUNT(*) FROM messages m, biggest b WHERE m.session_id=b.sid)                    AS all_msgs,
      (SELECT SUM(LENGTH(m.meta)) FROM messages m, biggest b WHERE m.session_id=b.sid)         AS meta_bytes
    """);

Q("meta bytes of the LAST 5 user turns (what the UI shows on open)", """
    WITH ranked AS (
      SELECT id, session_id, role, sort_order, LENGTH(meta) AS mb,
             SUM(CASE WHEN role='user' THEN 1 ELSE 0 END)
               OVER (ORDER BY sort_order ROWS UNBOUNDED PRECEDING) AS turn_no
      FROM messages WHERE session_id = '4n_xBR24HcNwwkcAcl4u1'
    ), last5 AS (SELECT MAX(turn_no) AS mx FROM ranked)
    SELECT COUNT(*) AS msgs, SUM(mb) AS meta_bytes, MAX(turn_no) AS max_turn
    FROM ranked, last5 WHERE ranked.turn_no > last5.mx - 5
    """);

Q("top sessions: avg meta per message + turn count", """
    SELECT s.id, substr(s.title,1,30) AS title,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id) AS msgs,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id AND m.role='user') AS turns,
      (SELECT SUM(LENGTH(m.meta)) FROM messages m WHERE m.session_id=s.id) AS meta_bytes
    FROM sessions s
    ORDER BY meta_bytes DESC LIMIT 6
    """);

Q("summary position vs loaded window (last 5 turns)", """
    WITH ranked AS (
      SELECT id, role, sort_order, created_at,
             instr(meta,'"compactSummary"') > 0 AS is_summary,
             instr(meta,'"compactBoundary"') > 0 AS is_boundary,
             SUM(CASE WHEN role='user' THEN 1 ELSE 0 END)
               OVER (ORDER BY sort_order ROWS UNBOUNDED PRECEDING) AS turn_no
      FROM messages WHERE session_id = '4n_xBR24HcNwwkcAcl4u1'
    )
    SELECT
      (SELECT MAX(turn_no) FROM ranked)                                  AS max_turn,
      (SELECT COUNT(*) FROM ranked WHERE is_summary)                     AS summary_count,
      (SELECT GROUP_CONCAT(turn_no) FROM ranked WHERE is_summary)        AS summary_turns,
      (SELECT COUNT(*) FROM ranked WHERE is_boundary)                    AS boundary_count,
      (SELECT GROUP_CONCAT(turn_no) FROM ranked WHERE is_boundary)       AS boundary_turns
    """);

Q("does the last-5-turn window always contain the newest summary? (all sessions)", """
    WITH ranked AS (
      SELECT session_id, role, sort_order, LENGTH(meta) AS meta_len,
             instr(meta,'"compactSummary"') > 0 AS is_summary,
             SUM(CASE WHEN role='user' THEN 1 ELSE 0 END)
               OVER (PARTITION BY session_id ORDER BY sort_order ROWS UNBOUNDED PRECEDING) AS turn_no
      FROM messages
    ), per_session AS (
      SELECT session_id,
             MAX(turn_no) AS max_turn,
             MAX(CASE WHEN is_summary THEN turn_no END) AS last_summary_turn,
             SUM(CASE WHEN is_summary THEN 1 ELSE 0 END) AS summary_count,
             SUM(meta_len) AS meta_bytes
      FROM ranked GROUP BY session_id
    )
    SELECT
      SUM(CASE WHEN summary_count > 0 THEN 1 ELSE 0 END)                          AS sessions_with_summary,
      SUM(CASE WHEN summary_count > 0 AND last_summary_turn > max_turn - 5
               THEN 1 ELSE 0 END)                                                 AS summary_inside_window,
      SUM(CASE WHEN summary_count > 0 AND (last_summary_turn IS NULL OR last_summary_turn <= max_turn - 5)
               THEN 1 ELSE 0 END)                                                 AS summary_OUTSIDE_window
    FROM per_session
    """);

Q("sessions that WOULD hit the full-load fallback, by meta size", """
    WITH ranked AS (
      SELECT session_id, role, sort_order, LENGTH(meta) AS meta_len,
             instr(meta,'"compactSummary"') > 0 AS is_summary,
             SUM(CASE WHEN role='user' THEN 1 ELSE 0 END)
               OVER (PARTITION BY session_id ORDER BY sort_order ROWS UNBOUNDED PRECEDING) AS turn_no
      FROM messages
    ), per_session AS (
      SELECT session_id, MAX(turn_no) AS max_turn,
             MAX(CASE WHEN is_summary THEN turn_no END) AS last_summary_turn,
             SUM(CASE WHEN is_summary THEN 1 ELSE 0 END) AS summary_count,
             SUM(meta_len) AS meta_bytes,
             COUNT(*) AS msg_count
      FROM ranked GROUP BY session_id
    )
    SELECT session_id, msg_count, max_turn, last_summary_turn, summary_count,
           meta_bytes, ROUND(meta_bytes/1048576.0,1) AS meta_mb
    FROM per_session
    WHERE summary_count > 0 AND (last_summary_turn IS NULL OR last_summary_turn <= max_turn - 5)
    ORDER BY meta_bytes DESC LIMIT 12
    """);

// Drill into the single largest message.
Console.WriteLine("### largest message: per-key sizes + tool output sizes");
using (var cmd = conn.CreateCommand())
{
    cmd.CommandText = "SELECT id, meta FROM messages ORDER BY LENGTH(meta) DESC LIMIT 1";
    using var r = cmd.ExecuteReader();
    if (r.Read())
    {
        var id = r.GetString(0);
        var meta = r.GetString(1);
        Console.WriteLine($"  id={id}   meta={meta.Length:N0} chars");
        using var doc = JsonDocument.Parse(meta);
        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            var raw = prop.Value.GetRawText();
            Console.WriteLine($"    {prop.Name,-16} {raw.Length,10:N0} chars");
        }

        if (doc.RootElement.TryGetProperty("toolCalls", out var tcs) && tcs.ValueKind == JsonValueKind.Array)
        {
            Console.WriteLine($"  toolCalls = {tcs.GetArrayLength()}");
            var i = 0;
            foreach (var tc in tcs.EnumerateArray())
            {
                var outLen = tc.TryGetProperty("output", out var o) ? o.GetRawText().Length : 0;
                var name = tc.TryGetProperty("name", out var n) ? n.GetString() : "?";
                Console.WriteLine($"    [{i}] {name,-26} output={outLen,10:N0} chars");
                if (++i >= 10) { Console.WriteLine("    ..."); break; }
            }
        }
        if (doc.RootElement.TryGetProperty("segments", out var segs) && segs.ValueKind == JsonValueKind.Array)
        {
            Console.WriteLine($"  segments = {segs.GetArrayLength()}");
        }
        Console.WriteLine($"  thinking head: {Truncate(doc.RootElement.TryGetProperty("thinking", out var th) ? (th.GetString() ?? "") : "", 120)}");
    }
}

static string Truncate(string s, int n) => s.Length <= n ? s : s[..n] + "...";
