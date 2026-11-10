// Agent 变更集的数据模型（ChangeSet / FileChange / FileSnapshot）。从 AgentChangeTools.cs 拆出来的。
//
// 拆的理由：这三个类是**纯数据载体**，字段一起改、一起读、一起序列化；而它们的方法宿主
// （记录 / 比对 / 回滚）各有各的判据。模型搬出来以后，改字段只需要看这一个文件。
//
// 保持嵌套（而不是提到命名空间下）：它们只被 AgentChangeTools 自己用，提成顶层类型
// 就等于把三个内部结构升成对外契约。
using System.Text.Json;

namespace WishfulClaw.Agent.Tools.AgentChanges;

public static partial class AgentChangeTools
{
    // ── Internal models ──

    private sealed class ChangeSet
    {
        public string RunId { get; set; } = string.Empty;
        public string? SessionId { get; set; }
        public string Status { get; set; } = "open";
        public List<FileChange> Changes { get; } = new();
        public long CreatedAt { get; set; }
        public long UpdatedAt { get; set; }

        /// <summary>
        /// T-134：变更序号的单调计数器。**不能**用 `Changes.Count` —— 容量闸会从
        /// 头部砍最旧的，`Count` 回退会让下一条 id 撞上已存在的编号。
        /// </summary>
        public int NextChangeSeq;
    }

    private sealed class FileChange
    {
        public string Id { get; set; } = string.Empty;
        public string RunId { get; set; } = string.Empty;
        public string? SessionId { get; set; }
        public string FilePath { get; set; } = string.Empty;
        public string Transport { get; set; } = "local";
        public string Op { get; set; } = "modify";
        public string Status { get; set; } = "open";
        public FileSnapshot Before { get; set; } = new();
        public FileSnapshot After { get; set; } = new();
        public long CreatedAt { get; set; }
        public long? RevertedAt { get; set; }
    }

    private sealed class FileSnapshot
    {
        public bool Exists { get; set; }
        public string? Text { get; set; }
        public string? FullText { get; set; }
        public string? PreviewText { get; set; }
        public string? TailPreviewText { get; set; }
        public bool? TextOmitted { get; set; }
        public string? Hash { get; set; }
        public long Size { get; set; }
        public int? LineCount { get; set; }
    }
}
