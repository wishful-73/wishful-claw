// T-454 刀 4：压缩前的进度快照 —— 写到项目固定路径、摘要里给得出锚点、不该写的地方一律不写。
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Infrastructure.Db;

namespace WishfulClaw.SessionTaskCascadeRegressionTests;

internal static partial class Program
{
    /// <summary>
    /// 快照的三条判据：
    /// 1. 项目会话：文件写到 `<工作目录>/.wishful-claw/notes/progress-snapshot.md`，内容是那一刻的事实；
    /// 2. 锚点：只带「阶段 / 进度 / 最后 commit + 路径」，不把整份快照塞回上下文；
    /// 3. 不该写的一律不写：非项目会话、SSH 远端项目都返回 null，且不在本地留文件。
    /// </summary>
    private static void RunProgressSnapshotSuite(string dbPath)
    {
        var projectRoot = Path.Combine(Path.GetDirectoryName(dbPath)!, "snap-project");
        var snapshotPath = Path.Combine(projectRoot, ".wishful-claw", "notes", "progress-snapshot.md");

        ExpectNoError(DbProjectTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "p-snap");
            w.WriteString("name", "Snapshot Project");
            w.WriteString("workingFolder", projectRoot);
        })), "snapshot project created");
        ExpectNoError(DbGlobalTaskTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "gt-snap");
            w.WriteString("title", "Snapshot stage task");
        })), "snapshot task created");
        CreateSession(dbPath, "s-snap", title: "Snapshot Session", projectId: "p-snap");

        var db = DbClient.GetClient();
        db.Execute(
            "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, " +
            "instruction, status, latest_report, error, artifacts, created_at, updated_at, completed_at) VALUES " +
            "('gd-snap-a', 'gt-snap', 'p-snap', 's-snap', NULL, 'work_request', '第一件活', 'completed', NULL, NULL, " +
            "'[{\"kind\":\"commit\",\"value\":\"ddd444\"}]', 1, 1, NULL)");
        db.Execute(
            "INSERT INTO global_task_dispatches (id, global_task_id, project_id, session_id, source_session_id, kind, " +
            "instruction, status, latest_report, error, artifacts, created_at, updated_at, completed_at) VALUES " +
            "('gd-snap-b', 'gt-snap', 'p-snap', 's-snap', NULL, 'work_request', '第二件活', 'in_progress', NULL, NULL, " +
            "NULL, 2, 2, NULL)");

        var anchor = ProjectProgressSnapshot.TryWriteAndAnchor("s-snap");
        Assert(anchor is not null, "project session produces a progress anchor");
        Assert(anchor!.Contains("项目进度快照", StringComparison.Ordinal), "anchor names the snapshot");
        Assert(anchor.Contains("进度：1/2", StringComparison.Ordinal), "anchor carries the done/total numbers");
        Assert(anchor.Contains("ddd444", StringComparison.Ordinal), "anchor carries the last commit");
        Assert(anchor.Contains(ProjectProgressSnapshot.RelativePath, StringComparison.Ordinal),
            "anchor tells the model where to read the full snapshot");

        Assert(File.Exists(snapshotPath), "snapshot file lands at the fixed relative path inside the project");
        var body = File.ReadAllText(snapshotPath);
        Assert(body.Contains("- 项目：p-snap", StringComparison.Ordinal), "snapshot body names the project");
        Assert(body.Contains("- 进度：1 / 2", StringComparison.Ordinal), "snapshot body carries the progress");
        Assert(body.Contains("ddd444", StringComparison.Ordinal), "snapshot body carries the last commit");
        Assert(body.Contains("gd-snap-b", StringComparison.Ordinal), "snapshot body lists the running dispatch");

        // ── 非项目会话：没有「项目进度」可言，一个字都不该写 ──
        CreateSession(dbPath, "s-snap-plain", title: "Plain Session", projectId: null);
        AssertEqual<string?>(null, ProjectProgressSnapshot.TryWriteAndAnchor("s-snap-plain"),
            "session without a project writes nothing");

        // ── SSH 远端项目：本地盘写进去没人会读，跳过 ──
        ExpectNoError(DbProjectTools.Create(Params(dbPath, w =>
        {
            w.WriteString("id", "p-snap-ssh");
            w.WriteString("name", "Remote Project");
            w.WriteString("sshConnectionId", "ssh-1");
        })), "remote snapshot project created");
        CreateSession(dbPath, "s-snap-ssh", title: "Remote Session", projectId: "p-snap-ssh");
        AssertEqual<string?>(null, ProjectProgressSnapshot.TryWriteAndAnchor("s-snap-ssh"),
            "remote (SSH) project skips the local snapshot");

        // ── 不存在的会话：也是「不写」，不是抛 ──
        AssertEqual<string?>(null, ProjectProgressSnapshot.TryWriteAndAnchor("s-does-not-exist"),
            "unknown session is a no-op, not an exception");
    }
}
