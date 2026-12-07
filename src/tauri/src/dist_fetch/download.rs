//! 大包下载：一次连接一次，断了按 `.part` 续，最多 `DOWNLOAD_ATTEMPTS` 次（T-528 从 `dist_fetch` 拆出）。
//!
//! 拆出来的理由：续传 + 重试 + 哈希接续这三件事是一套公式，公式写错的表现是
//! 「摘要对、解压失败」，查起来极贵；所以它连单测一起单独成文件，`mod.rs` 只管
//! 清单解析 / 解压 / 版本记录。

use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::{hex_lower, CANCELLED, DOWNLOAD_TIMEOUT, USER_AGENT};

// ──────────────────────── 下载 ────────────────────────

/// 一条连接一口气下到断线的次数上限。国内链路对大文件几乎必然要断一两次，
/// 所以这个数字不是「容错」，是正常路径（T-528）。
const DOWNLOAD_ATTEMPTS: usize = 5;
/// 第一次重试前等多久；之后每次翻倍，最长 16 秒。
const RETRY_BASE: Duration = Duration::from_secs(1);
/// 停滞阈值：这么久没收到**任何**新字节就判这条连接死了（T-558）。
///
/// 为什么必须有：`DOWNLOAD_TIMEOUT`（1800 秒）是**整个请求**的上限，不是「多久没动静」。
/// 2026-12-02 实测：`node-v26.14.0-win-x64.zip.part` 停在 9.9 MB，60 秒没长一个字节，
/// 而界面上还是那个进度条、日志里一行都没有 —— 用户只能干等半小时才看到失败。
#[cfg(not(test))]
const STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// 单测里缩短，否则一条用例要真等半分钟。判据相同，只差数字。
#[cfg(test)]
const STALL_TIMEOUT: Duration = Duration::from_millis(150);

/// 下载到 `.part`，返回实际算出来的 sha256。取消时删文件并返回 `CANCELLED`。
///
/// 边下边算是刻意的：先落盘再读一遍算哈希，等于把 110 MiB 多读一次，
/// 而且中间那一小段窗口里文件是「未校验」的。
///
/// **断了续、续不上才重来**（T-528）：对 GitHub / nodejs.org 的直连在国内链路上
/// 跑到几十 MB 被 reset 是常态（同一 URL 用 `curl.exe` 也会在二十秒里
/// `Recv failure: Connection was reset`）。所以「一次连接下完」这个前提本身不成立：
/// `download_once` 负责一次连接，这里负责把 `.part` 已有长度当续传位点重来。
pub(crate) async fn download(
    client: &reqwest::Client,
    url: &str,
    part: &Path,
    mut progress: impl FnMut(u64, u64),
    mut retrying: impl FnMut(usize, u64),
    cancelled: impl Fn() -> bool,
) -> Result<String, String> {
    let mut attempt = 1usize;
    loop {
        match download_once(client, url, part, &mut progress, &cancelled).await {
            Ok(hash) => return Ok(hash),
            Err(failure) => {
                if failure.message == CANCELLED || !failure.retryable {
                    return Err(failure.message);
                }
                if attempt >= DOWNLOAD_ATTEMPTS {
                    return Err(format!("{}（已重试 {} 次）", failure.message, attempt - 1));
                }
                // 排到「续传」而不是「失败」：一来 `.part` 就在那儿，二来静默等十几秒
                // 在界面上跟卡死没区别，得让用户看见「断了，正在接上」。
                let resumed = fs::metadata(part).map(|meta| meta.len()).unwrap_or(0);
                retrying(attempt, resumed);
                let backoff = RETRY_BASE * (1u32 << (attempt - 1).min(4));
                tokio::time::sleep(backoff).await;
                attempt += 1;
            }
        }
    }
}

/// 一次连接的下载：从 `.part` 当前长度处续，或整包重来。
///
/// 三种响应分得很清，因为混淆的代价是「摘要对、解压失败」，那种账最难查：
///   - `206 Partial Content` → 真的续上了，哈希从已有前缀接着算；
///   - `200 OK` → 源不认 `Range`（或本来没续），**截断**从零写；
///   - `416` → `.part` 比远端还长（换了版本 / 换了包），删掉重来。
async fn download_once(
    client: &reqwest::Client,
    url: &str,
    part: &Path,
    progress: &mut impl FnMut(u64, u64),
    cancelled: &impl Fn() -> bool,
) -> Result<String, Failure> {
    let existing = fs::metadata(part).map(|meta| meta.len()).unwrap_or(0);
    let mut request = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(DOWNLOAD_TIMEOUT);
    if existing > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={existing}-"));
    }

    let mut response = request
        .send()
        .await
        .map_err(|err| fail(format!("下载 {url} 失败：{err}"), true))?;
    let status = response.status();

    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = fs::remove_file(part);
        return Err(fail("续传位置失效，重新下载", true));
    }
    if !status.is_success() {
        return Err(fail(
            format!("下载 {url} 返回 HTTP {status}"),
            status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS,
        ));
    }

    let resuming = status == reqwest::StatusCode::PARTIAL_CONTENT && existing > 0;
    let (mut hasher, mut received, mut file_handle, total) = if resuming {
        let (hasher, already) = seed_hasher(part)
            .map_err(|err| fail(format!("读 {} 失败：{err}", part.display()), true))?;
        let handle = fs::OpenOptions::new()
            .append(true)
            .open(part)
            .map_err(|err| fail(format!("打开 {} 失败：{err}", part.display()), true))?;
        let total = response
            .content_length()
            .map(|left| left + already)
            .unwrap_or(0);
        (hasher, already, handle, total)
    } else {
        let handle = fs::File::create(part)
            .map_err(|err| fail(format!("创建 {} 失败：{err}", part.display()), true))?;
        let total = response.content_length().unwrap_or(0);
        (Sha256::new(), 0u64, handle, total)
    };

    progress(received, total);

    loop {
        // T-558：每一次读都套一个停滞计时。连接半死（TCP 不报错、只是不发数据）时，
        // 只有这里能发现；否则要等整个 `DOWNLOAD_TIMEOUT` 才肯失败。
        let next = match tokio::time::timeout(STALL_TIMEOUT, response.chunk()).await {
            Err(_) => {
                let got = received;
                return Err(fail(
                    format!(
                        "下载停滞：{} 秒内没有新数据（已下 {got} 字节，将续传重试）",
                        STALL_TIMEOUT.as_secs()
                    ),
                    true,
                ));
            }
            Ok(Err(err)) => return Err(fail(format!("下载中断：{err}"), true)),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(chunk))) => chunk,
        };
        if cancelled() {
            drop(file_handle);
            let _ = fs::remove_file(part);
            return Err(fail(CANCELLED, false));
        }
        hasher.update(&next);
        file_handle
            .write_all(&next)
            .map_err(|err| fail(format!("写 {} 失败：{err}", part.display()), true))?;
        received += next.len() as u64;
        progress(received, total);
    }

    file_handle
        .flush()
        .map_err(|err| fail(format!("写 {} 失败：{err}", part.display()), true))?;
    drop(file_handle);

    // 长度对不上就是被掐了：报成可重试，`.part` 留给下一次续。
    if total > 0 && received < total {
        return Err(fail(
            format!("连接提前结束（{received} / {total} 字节，下次接着下）"),
            true,
        ));
    }

    Ok(hex_lower(&hasher.finalize()))
}

/// 续传前把 `.part` 已有前缀喂回 hasher —— 接的不是连接，是文件。
fn seed_hasher(part: &Path) -> std::io::Result<(Sha256, u64)> {
    use std::io::Read;

    let mut file = fs::File::open(part)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        total += read as u64;
    }
    Ok((hasher, total))
}

/// 下载失败的内部形态：`retryable` 区分「链路断了，续上再来」与
/// 「源那边就没有这个文件，再来也白来」。
struct Failure {
    message: String,
    retryable: bool,
}

fn fail(message: impl Into<String>, retryable: bool) -> Failure {
    Failure {
        message: message.into(),
        retryable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    mod stall {
        use super::super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        /// 声明 8 字节、只发 4 字节，然后**不发也不关** —— 半死连接。
        /// 这正是 2026-12-02 那台机器的形态：`.part` 停在 9.9 MB，`chunk()` 永不返回。
        async fn serve_half_dead() -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buffer = [0u8; 1024];
                let _ = stream.read(&mut buffer).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nabcd")
                    .await;
                // 不 shutdown、不再发：让客户端挂在 `chunk()` 上。
                tokio::time::sleep(Duration::from_secs(10)).await;
            });
            format!("http://{address}/pkg.zip")
        }

        #[tokio::test]
        async fn half_dead_connection_is_reported_as_retryable() {
            let url = serve_half_dead().await;
            let dir = std::env::temp_dir().join(format!(
                "wc-stall-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let part = dir.join("pkg.zip.part");
            let client = reqwest::Client::new();

            let error = download_once(&client, &url, &part, &mut |_, _| {}, &|| false)
                .await
                .expect_err("半死连接必须报出来，不能无限等");

            assert!(error.retryable, "停滞要可重试，`.part` 留给续传");
            assert!(
                error.message.contains("下载停滞"),
                "要能读懂：{}",
                error.message
            );
            // 已经收到的部分要留在 `.part` 里，下一轮续传靠它。
            assert_eq!(std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0), 4);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    mod resume {
        use super::super::*;
        use std::path::PathBuf;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};

        /// 剧本里的一步：这条连接怎么回。
        struct Step {
            partial: bool,
            content_length: usize,
            send: usize,
            body: &'static [u8],
        }

        async fn read_request(stream: &mut TcpStream) -> String {
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let read = stream.read(&mut chunk).await.unwrap();
                if read == 0 {
                    break;
                }
                buffer.extend_from_slice(&chunk[..read]);
                if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            String::from_utf8_lossy(&buffer).into_owned()
        }

        /// 起一个只服务 `steps` 条连接的假源，返回 URL 与「收到过哪些请求」。
        async fn serve(steps: Vec<Step>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                let mut seen = Vec::new();
                for step in steps {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    seen.push(read_request(&mut stream).await);
                    let head = format!(
                        "HTTP/1.1 {}\r\nContent-Length: {}\r\n{}\r\n",
                        if step.partial {
                            "206 Partial Content"
                        } else {
                            "200 OK"
                        },
                        step.content_length,
                        if step.partial {
                            "Content-Range: bytes 4-7/8\r\n"
                        } else {
                            ""
                        }
                    );
                    stream.write_all(head.as_bytes()).await.unwrap();
                    stream
                        .write_all(&step.body[..step.send])
                        .await
                        .unwrap();
                    // 直接 drop 连接 = 面板断线，跟 GitHub 那边一个效果。
                    let _ = stream.shutdown().await;
                }
                seen
            });
            (format!("http://{address}/pkg.zip"), handle)
        }

        fn scratch(name: &str) -> PathBuf {
            let dir = std::env::temp_dir().join(format!(
                "wc-dist-fetch-{name}-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            dir.join("pkg.zip.part")
        }

        fn sha_of(bytes: &[u8]) -> String {
            let mut hasher = Sha256::new();
            hasher.update(bytes);
            hex_lower(&hasher.finalize())
        }

        #[tokio::test]
        async fn resumes_from_part_when_server_honours_range() {
            let (url, server) = serve(vec![
                Step {
                    partial: false,
                    content_length: 8,
                    send: 4,
                    body: b"ABCDEFGH",
                },
                Step {
                    partial: true,
                    content_length: 4,
                    send: 4,
                    body: b"EFGH",
                },
            ])
            .await;
            let part = scratch("resume");
            let client = reqwest::Client::new();

            let hash = download(&client, &url, &part, |_, _| {}, |_, _| {}, || false)
                .await
                .expect("续传后应当下完");

            assert_eq!(hash, sha_of(b"ABCDEFGH"), "续传后摘要必须按整包算");
            assert_eq!(fs::read(&part).unwrap(), b"ABCDEFGH", "不能重复也不能缺");
            let requests = server.await.unwrap();
            assert_eq!(requests.len(), 2);
            assert!(
                requests[1].to_lowercase().contains("range: bytes=4-"),
                "第二次必须从断点续，实际请求：{}",
                requests[1]
            );
        }

        #[tokio::test]
        async fn restarts_from_zero_when_server_ignores_range() {
            let (url, server) = serve(vec![
                Step {
                    partial: false,
                    content_length: 8,
                    send: 4,
                    body: b"ABCDEFGH",
                },
                // 明明带了 Range 也只回 200 整包：这时必须截断重写。
                Step {
                    partial: false,
                    content_length: 8,
                    send: 8,
                    body: b"ABCDEFGH",
                },
            ])
            .await;
            let part = scratch("restart");
            let client = reqwest::Client::new();

            let hash = download(&client, &url, &part, |_, _| {}, |_, _| {}, || false)
                .await
                .expect("整包重来后应当下完");

            assert_eq!(hash, sha_of(b"ABCDEFGH"));
            assert_eq!(fs::read(&part).unwrap(), b"ABCDEFGH", "不许拼出半旧半新");
            assert_eq!(server.await.unwrap().len(), 2);
        }
    }
}
