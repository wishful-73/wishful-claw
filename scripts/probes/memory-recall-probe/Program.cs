// T-149 遗留项探针：指针化之后，记忆到底还能不能被拿到？
//
// 用法:
//   dotnet run --project scripts/probes/memory-recall-probe -- <index.db 路径>
//
// 背景（别跳过，这是判据的来源）：
//   指针化把「MEMORY.md 全文进系统提示」改成了「只给一行路径」。这意味着
//   记忆能不能被看到，完全取决于另外两条通路：
//     ① memory_hot_read 工具 —— 走文件，读的是 MEMORY.md 本体
//     ② memory recall —— 走 SQLite 的 memory_entries 表，**不读 MEMORY.md**
//
//   实机日志里 recall 一直是 `merged=0 / nothing injected / no_match`。
//   所以必须先分清：是「表是空的」（索引从没建过）还是「表有内容但检索不到」
//   （阈值/查询词的问题）。两者的修法完全相反，不能混着猜。
//
// 只读打开，不写库。
using Microsoft.Data.Sqlite;
using System.Text;

var dbPath = args.Length > 0
    ? args[0]
    : Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        ".wishful-claw-tauri-dev",
        "index.db");

if (!File.Exists(dbPath))
{
    Console.WriteLine($"找不到数据库：{dbPath}");
    return 2;
}

Console.WriteLine($"db: {dbPath}  ({new FileInfo(dbPath).Length / 1048576.0:F1} MB)");
Console.WriteLine();

var csb = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly };
using var conn = new SqliteConnection(csb.ToString());
conn.Open();

void Q(string label, string sql)
{
    Console.WriteLine($"### {label}");
    try
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        using var r = cmd.ExecuteReader();
        var rows = 0;
        while (r.Read())
        {
            var sb = new StringBuilder("  ");
            for (var i = 0; i < r.FieldCount; i++)
            {
                sb.Append(r.GetName(i)).Append(" = ");
                var value = r.IsDBNull(i) ? "NULL" : Convert.ToString(r.GetValue(i));
                if (value is { Length: > 160 }) value = value[..160] + "…";
                sb.Append(value).Append("   ");
            }
            Console.WriteLine(sb.ToString().TrimEnd());
            rows++;
        }
        if (rows == 0) Console.WriteLine("  (0 行)");
    }
    catch (Exception ex)
    {
        Console.WriteLine($"  查询失败：{ex.Message}");
    }
    Console.WriteLine();
}

// ── ① 库里到底有哪些表（先确认表名，别假设）──
Q("sqlite_master: 与 memory 相关的表/索引", """
    SELECT type, name FROM sqlite_master
    WHERE name LIKE '%memor%'
    ORDER BY type, name
    """);

// ── ② memory_entries 的基本面 ──
Q("memory_entries: 总量 / scope 分布 / 时间跨度", """
    SELECT scope, COUNT(*) AS rows,
           MIN(created_at) AS oldest, MAX(created_at) AS newest
    FROM memory_entries
    GROUP BY scope
    ORDER BY rows DESC
    """);

// ── ③ 有没有启用状态位（停用的条目不参与召回，但仍在表里）──
Q("memory_entries: 列清单", """
    SELECT name, type FROM pragma_table_info('memory_entries')
    """);

// ── ④ 内容样例（证明表里不是垃圾数据）──
Q("memory_entries: 最新 5 条标题", """
    SELECT id, scope, SUBSTR(title,1,60) AS title, LENGTH(content) AS content_len
    FROM memory_entries
    ORDER BY created_at DESC LIMIT 5
    """);

// ── ⑤ status 分布 —— 召回只认 active/warm，别的状态在表里但永远召回不到 ──
// 这是「表有数据但 recall 恒空」的第二个候选原因，必须显式排除。
Q("memory_entries: status 分布（召回只认 active / warm）", """
    SELECT scope, status, COUNT(*) AS rows,
           SUM(CASE WHEN status IN ('active','warm') THEN 1 ELSE 0 END) AS recallable
    FROM memory_entries
    GROUP BY scope, status
    ORDER BY scope, status
    """);

// ── ⑥ global scope 的全部条目，逐条看能不能召回 ──
Q("global scope 全部条目（当前会话跑的就是 global）", """
    SELECT id, status, priority, SUBSTR(title,1,50) AS title, updated_at
    FROM memory_entries
    WHERE scope = 'global'
    ORDER BY updated_at DESC
    """);

// ── ⑦ FTS 虚表与主表是否同步：FTS 空而主表有 ⇒ 召回必然恒空 ──
Q("FTS 同步状态（主表 vs 虚表行数）", """
    SELECT (SELECT COUNT(*) FROM memory_entries) AS entries,
           (SELECT COUNT(*) FROM memory_fts)     AS fts_rows
    """);

// ── ⑧ 直接试一次 FTS 匹配，验证虚表里真能搜到东西 ──
Q("FTS 直接检索 global 关键字 '记忆'（不设 status 过滤）", """
    SELECT e.id, e.scope, e.status, SUBSTR(e.title,1,40) AS title
    FROM memory_fts f JOIN memory_entries e ON e.id = f.rowid
    WHERE memory_fts MATCH '记忆'
    LIMIT 8
    """);

// ── ⑨ 反向验证：用库里**真实存在**的词去搜，看 recall 通路本身通不通 ──
// 如果这些也全是 0 行，才是检索层坏了；如果这些能出结果，那 no_match 就是
// 「探针发的那句话跟记忆没有交集」—— 正确结果，不是缺陷。
Q("FTS 用真实存在的词检索 'wishful'", """
    SELECT e.id, e.scope, e.status, SUBSTR(e.title,1,50) AS title
    FROM memory_fts f JOIN memory_entries e ON e.id = f.rowid
    WHERE memory_fts MATCH 'wishful' AND e.scope = 'global' AND e.status IN ('active','warm')
    LIMIT 8
    """);

Q("FTS 用真实存在的词检索 '验证'", """
    SELECT e.id, e.scope, e.status, SUBSTR(e.title,1,50) AS title
    FROM memory_fts f JOIN memory_entries e ON e.id = f.rowid
    WHERE memory_fts MATCH '验证' AND e.scope = 'global' AND e.status IN ('active','warm')
    LIMIT 8
    """);

// ── ⑩ 对照：探针实际发的那句话里有几个词能命中 ──
Q("探针实际发的消息（内存负载验证…）里的词，逐个试", """
    SELECT '内存' AS kw, COUNT(*) AS hits FROM memory_fts WHERE memory_fts MATCH '内存'
    UNION ALL SELECT '负载', COUNT(*) FROM memory_fts WHERE memory_fts MATCH '负载'
    UNION ALL SELECT '验证', COUNT(*) FROM memory_fts WHERE memory_fts MATCH '验证'
    UNION ALL SELECT '收到', COUNT(*) FROM memory_fts WHERE memory_fts MATCH '收到'
    """);

// ── ⑪ 关键：LIKE 兜底是 **AND** 拼接（MemoryFtsService.cs:131）──
// 同一批词，AND 命中 0 条不等于每个词都命中 0 条。
// 这决定了 no_match 是「词不在库里」还是「AND 把本该命中的掐掉了」。
Q("同一批词：逐个 OR（各自单独能命中多少）", """
    SELECT '开发' AS kw, COUNT(*) AS hits FROM memory_entries WHERE scope='global' AND status IN ('active','warm') AND (title LIKE '%开发%' OR content LIKE '%开发%')
    UNION ALL SELECT '环境', COUNT(*) FROM memory_entries WHERE scope='global' AND status IN ('active','warm') AND (title LIKE '%环境%' OR content LIKE '%环境%')
    UNION ALL SELECT '关键', COUNT(*) FROM memory_entries WHERE scope='global' AND status IN ('active','warm') AND (title LIKE '%关键%' OR content LIKE '%关键%')
    UNION ALL SELECT '验证', COUNT(*) FROM memory_entries WHERE scope='global' AND status IN ('active','warm') AND (title LIKE '%验证%' OR content LIKE '%验证%')
    """);

Q("同一批词：AND 拼接（LIKE 兜底的真实行为）", """
    SELECT COUNT(*) AS hits FROM memory_entries
    WHERE scope='global' AND status IN ('active','warm')
      AND (title LIKE '%开发%' OR content LIKE '%开发%')
      AND (title LIKE '%环境%' OR content LIKE '%环境%')
      AND (title LIKE '%关键%' OR content LIKE '%关键%')
      AND (title LIKE '%验证%' OR content LIKE '%验证%')
    """);

Console.WriteLine("### 判读");
Console.WriteLine("  ① entries = 0            → 索引从没建过，recall 恒 no_match 是必然的。");
Console.WriteLine("  ② entries > 0 且 fts 同步 → 索引健康；no_match 只能是「查询词跟记忆没交集」");
Console.WriteLine("                             或「阈值过滤掉了」，不是索引坏了。");
Console.WriteLine("  ③ ⑨ 那组用真实存在的词能出结果 → 检索通路本身是通的，");
Console.WriteLine("     那么探针那句「内存负载验证…」搜不到东西就是**正确结果**，不是缺陷。");
Console.WriteLine();
Console.WriteLine("  别把 ③ 误读成「recall 坏了」—— 判断依据是 ⑨ 能不能出结果，不是 no_match 本身。");
return 0;
