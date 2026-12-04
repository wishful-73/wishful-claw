namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// 一条终端输出分片：`Seq` 单调递增，`Data` 是 pty 吐出来的**原始字节**（未解码、未渲染、未剥哨兵）。
/// </summary>
/// <remarks>
/// 为什么存字节而不是字符串：pty 的一次 read 完全可以在一个 UTF-8 多字节序列中间断开
/// （中文一个字三字节，`\u4e2d` 被拆成 `e4` / `b8` / `ad` 两次读回来是常态）。
/// 如果这里先 `Encoding.UTF8.GetString` 再存，被劈开的半个序列会变成 U+FFFD，
/// 回放时就是乱码，而且**永远修不回来** —— 原始字节已经丢了。解码留给消费方（和现在的 TS 侧一致：
/// 那边 `Buffer.byteLength(data,'utf8')` 记账、`renderTerminalBuffer` 才做显示转换）。
/// </remarks>
public sealed class PtyOutputChunk
{
    public PtyOutputChunk(long seq, byte[] data)
    {
        Seq = seq;
        Data = data;
    }

    public long Seq { get; }

    public byte[] Data { get; }

    public int ByteLength => Data.Length;
}

/// <summary>
/// 单个终端会话的输出环形缓冲。口径与 TS 侧 `terminal-handlers.ts` 逐项对齐，不得单方面改：
/// </summary>
/// <remarks>
/// <para>
/// 1. **容量按字节算，不按字符算**：`MaxBufferBytes = 64 * 1024`，与 TS 的
///    `MAX_OUTPUT_BUFFER_BYTES` 同值。按字符算的话中文会被放大三倍，两种后端切开关后
///    「同一条命令读到的尾部」就不一样长 —— 这是双轨期最难查的一类不一致。
/// </para>
/// <para>
/// 2. **超限从头部丢，但至少留一片**（`_chunks.Count > 1`）。与 TS 的
///    `while (bufferBytes > MAX && buffer.length > 1)` 一致：一条一次性吐出几百 KB 的命令
///    （比如 `type 大文件`）不会把缓冲清空，读的人至少还能看到尾部。
/// </para>
/// <para>
/// 3. **`Seq` 从 1 开始**：TS 侧是 `session.nextSeq += 1` 之后才建分片，所以第一片就是 1。
///    这里照抄，别改成 0 —— `read(afterSeq)` 的游标初值两边都约定为 0。
/// </para>
/// </remarks>
public sealed class PtyOutputBuffer
{
    /// <summary>与 TS `MAX_OUTPUT_BUFFER_BYTES` 同值（64 KB）。改这里必须同时改那边。</summary>
    public const int MaxBufferBytes = 64 * 1024;

    private readonly List<PtyOutputChunk> _chunks = new();

    private long _bytes;

    /// <summary>已分配出去的最大 seq；没有输出时为 0。</summary>
    public long NextSeq { get; private set; }

    public long BufferedBytes => _bytes;

    public int ChunkCount => _chunks.Count;

    /// <summary>追加一片输出，返回带 seq 的分片。</summary>
    public PtyOutputChunk Append(ReadOnlySpan<byte> data)
    {
        NextSeq += 1;
        var chunk = new PtyOutputChunk(NextSeq, data.ToArray());
        _chunks.Add(chunk);
        _bytes += chunk.ByteLength;

        while (_bytes > MaxBufferBytes && _chunks.Count > 1)
        {
            var dropped = _chunks[0];
            _chunks.RemoveAt(0);
            _bytes -= dropped.ByteLength;
        }

        return chunk;
    }

    /// <summary>`seq` 之后的所有分片。`seq = 0` 即整段缓冲。</summary>
    public List<PtyOutputChunk> ChunksAfter(long seq)
    {
        var result = new List<PtyOutputChunk>(_chunks.Count);
        foreach (var chunk in _chunks)
        {
            if (chunk.Seq > seq) result.Add(chunk);
        }

        return result;
    }

    /// <summary>整段缓冲的副本（`terminal:list` 的 `includeBuffer` 用）。</summary>
    public List<PtyOutputChunk> Snapshot() => new(_chunks);
}
