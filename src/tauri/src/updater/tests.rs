    use super::manifest::{self, release_page_url};
    use super::state::Inner;
    use serde_json::json;

    #[test]
    fn non_update_channels_are_not_claimed() {
        // 与 git.rs / http.rs 同一条守卫。
        for ch in ["cron:list", "api:request", "update2:status", "git:commit"] {
            assert!(!ch.starts_with("update:"));
        }
        assert!("update:status".starts_with("update:"));
    }

    #[test]
    fn release_page_url_is_derived_from_endpoint() {
        // 官网下载目录形状：清单在目录里，发布页就是那个目录。
        assert_eq!(
            release_page_url("https://wishful-claw.work/downloads/latest.yml"),
            "https://wishful-claw.work/downloads"
        );
        // GitHub Releases 形状保留兼容 —— 将来若要回 GitHub 分发不用改代码。
        assert_eq!(
            release_page_url(
                "https://github.com/wishful-73/wishful-claw/releases/latest/download/latest.yml"
            ),
            "https://github.com/wishful-73/wishful-claw/releases/latest"
        );
        // 只有域名时原样返回：砍成 `https:/` 就是坏地址。
        assert_eq!(
            release_page_url("https://wishful-claw.work"),
            "https://wishful-claw.work"
        );
    }

    #[test]
    fn resolve_url_joins_relative_name_to_manifest_directory() {
        assert_eq!(
            manifest::resolve_url(
                "https://wishful-claw.work/downloads/latest.yml",
                "WishfulClaw-2.0.7-x64-setup.exe"
            ),
            "https://wishful-claw.work/downloads/WishfulClaw-2.0.7-x64-setup.exe"
        );
        // 绝对地址原样返回 —— 清单搬去别的 CDN 时不必改这一层。
        assert_eq!(
            manifest::resolve_url("https://a.example/latest.yml", "https://cdn.example/x.exe"),
            "https://cdn.example/x.exe"
        );
    }

    /// 一份与 `scripts/lib/latest-manifest.mjs` 完全同形的清单。
    const MANIFEST: &str = "version: 2.0.7\n\
files:\n\
\x20 - url: WishfulClaw-2.0.7-x64-setup.exe\n\
\x20   sha512: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\n\
\x20   size: 132456789\n\
path: WishfulClaw-2.0.7-x64-setup.exe\n\
sha512: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\n\
releaseDate: '2026-11-27T11:00:00.000Z'\n";

    #[test]
    fn parses_electron_builder_shaped_manifest() {
        let parsed = manifest::parse(MANIFEST).expect("清单应当解析成功");
        assert_eq!(parsed.version, "2.0.7");
        assert_eq!(parsed.file.url, "WishfulClaw-2.0.7-x64-setup.exe");
        assert_eq!(parsed.file.size, 132_456_789);
        assert_eq!(parsed.release_notes_file, None);
    }

    #[test]
    fn parses_optional_release_notes_file() {
        let text = format!("{MANIFEST}releaseNotesFile: release-notes-2.0.7.md\n");
        let parsed = manifest::parse(&text).expect("带说明的清单也要能解");
        assert_eq!(
            parsed.release_notes_file.as_deref(),
            Some("release-notes-2.0.7.md")
        );
    }

    #[test]
    fn rejects_manifest_without_checksum() {
        // 没有 sha512 就不该放行：下完 130 MB 才说「没法校验」等于让用户白等。
        // 只删 `files` 项里那一行（4 空格缩进）；顶层 `sha512` 留着也不算数 ——
        // 有 `files` 时壳侧只认 `files[0]`。
        let text = MANIFEST.replace(
            "    sha512: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\n",
            "",
        );
        let error = manifest::parse(&text).expect_err("缺 sha512 必须报错");
        assert!(error.contains("sha512"), "错误要说清缺的是 sha512：{error}");
    }

    #[test]
    fn rejects_truncated_checksum_before_download() {
        let text = MANIFEST.replacen(
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
            "3q2+7w",
            1,
        );
        let error = manifest::parse(&text).expect_err("截断的摘要必须在下载前就被拒");
        assert!(error.contains("base64"), "错误要指明是摘要形状不对：{error}");
    }

    #[test]
    fn version_comparison_handles_width_and_prerelease() {
        // 位数不同的段按数值比 —— 字符串比较会得出 `2.0.10 < 2.0.7`。
        assert!(manifest::is_newer("2.0.10", "2.0.7"));
        assert!(!manifest::is_newer("2.0.7", "2.0.7"));
        assert!(!manifest::is_newer("2.0.6", "2.0.7"));
        // 预发布低于同号正式版。
        assert!(manifest::is_newer("2.0.7", "2.0.7-beta.1"));
        assert!(!manifest::is_newer("2.0.7-beta.1", "2.0.7"));
        // 缺段按 0 补。
        assert!(!manifest::is_newer("2.1", "2.1.0"));
        assert!(manifest::is_newer("2.1.1", "2.1"));
        // 带 `v` 前缀的标签同样认。
        assert!(manifest::is_newer("v2.1.0", "2.0.9"));
    }

    #[test]
    fn status_snapshot_shape_is_complete() {
        // `applyStatus()` 会把返回值整份写进 renderer state，缺字段就是 undefined。
        let inner = Inner::default();
        let out = inner.snapshot_json("1.0.6");
        for key in [
            "success",
            "phase",
            "currentVersion",
            "availableVersion",
            "downloadedVersion",
            "releaseNotes",
            "operationId",
            "expectedVersion",
            "error",
            "percent",
            "transferred",
            "total",
            "bytesPerSecond",
            "elapsedMs",
            "declaredInstallerSize",
            "distribution",
            "supportsAutoInstall",
            "releaseUrl",
        ] {
            assert!(out.get(key).is_some(), "快照缺字段 `{key}`");
        }
        assert_eq!(out["success"], json!(true));
        assert_eq!(out["phase"], json!("idle"));
    }

    #[test]
    fn download_progress_is_throttled_and_monotonic() {
        let mut inner = Inner::default();
        inner.begin_download();

        // 第一个 chunk 立刻发（last_emit 为空），后面 120ms 内的全部压掉。
        let first = inner.on_chunk(1_000, Some(10_000));
        assert!(first.is_some(), "首个进度必须立刻上报，否则界面像卡住了");
        for _ in 0..50 {
            assert!(inner.on_chunk(100, Some(10_000)).is_none(), "120ms 内不该重复上报");
        }

        let percent = first.unwrap()["percent"].as_f64().unwrap();
        assert!((percent - 10.0).abs() < 1.0, "1000/10000 应约 10%，实得 {percent}");

        // total 变小（服务端换了 Content-Length 之类）时 percent 不许倒退。
        let before = inner.percent.unwrap();
        inner.last_emit = None;
        let after = inner.on_chunk(0, Some(1_000_000)).unwrap();
        assert!(
            after["percent"].as_f64().unwrap() >= before,
            "percent 倒退会让进度条往回跳"
        );
    }

    #[test]
    fn content_length_feeds_both_total_and_declared_size() {
        let mut inner = Inner::default();
        inner.begin_download();
        inner.on_chunk(512, Some(4096));
        assert_eq!(inner.total, Some(4096));
        assert_eq!(inner.declared_installer_size, Some(4096));
    }

    #[test]
    fn begin_download_clears_previous_installer() {
        // 重新下载必须把上一轮的包作废，否则「下载完」指向的是旧文件。
        let mut inner = Inner::default();
        inner.installer_path = Some(std::path::PathBuf::from(r"C:\Temp\old.exe"));
        inner.downloaded_version = Some("2.0.6".to_string());
        inner.begin_download();
        assert!(inner.installer_path.is_none());
        assert!(inner.downloaded_version.is_none());
    }

    fn release(version: &str) -> manifest::ReleaseManifest {
        manifest::ReleaseManifest {
            version: version.to_string(),
            file: manifest::ReleaseFile {
                url: format!("WishfulClaw-{version}-x64-setup.exe"),
                sha512: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="
                    .to_string(),
                size: 1,
            },
            release_notes_file: None,
        }
    }

    #[test]
    fn available_announce_does_not_clobber_active_download() {
        // 后台下载中重查/巡检发现同一版本，不得把 phase 拉回 available、
        // 也不得清掉进度（否则界面退回「开始下载」，像进度被重置）。
        let mut inner = Inner::default();
        inner.begin_download();
        inner.on_chunk(512, Some(4096));
        let before_percent = inner.percent;
        let before_transferred = inner.transferred;

        let broadcast = inner.apply_available(
            release("2.0.7"),
            "notes".to_string(),
            "https://example.com/downloads".to_string(),
        );

        assert!(!broadcast, "下载中不应广播 update:available");
        assert_eq!(inner.phase, "downloading");
        assert!(inner.downloading);
        assert_eq!(inner.percent, before_percent);
        assert_eq!(inner.transferred, before_transferred);
    }

    #[test]
    fn available_announce_does_not_clobber_installing() {
        let mut inner = Inner::default();
        inner.phase = "installing";
        let broadcast = inner.apply_available(
            release("2.0.7"),
            "notes".to_string(),
            "https://example.com/downloads".to_string(),
        );
        assert!(!broadcast);
        assert_eq!(inner.phase, "installing");
    }

    #[test]
    fn available_announce_keeps_downloaded_same_version() {
        // 已经下好了同一版本的包，巡检再发现一次不能把「立即重启安装」擦成「开始下载」。
        let mut inner = Inner::default();
        inner.phase = "downloaded";
        inner.downloaded_version = Some("2.0.7".to_string());
        inner.installer_path = Some(std::path::PathBuf::from(r"C:\Temp\pkg.exe"));

        let broadcast = inner.apply_available(
            release("2.0.7"),
            "notes".to_string(),
            "https://example.com/downloads".to_string(),
        );

        assert!(!broadcast);
        assert_eq!(inner.phase, "downloaded");
        assert_eq!(inner.downloaded_version.as_deref(), Some("2.0.7"));
        assert!(inner.installer_path.is_some());
    }

    #[test]
    fn available_announce_replaces_stale_download() {
        let mut inner = Inner::default();
        inner.phase = "downloaded";
        inner.downloaded_version = Some("2.0.6".to_string());
        inner.installer_path = Some(std::path::PathBuf::from(r"C:\Temp\old.exe"));

        let broadcast = inner.apply_available(
            release("2.0.7"),
            "notes".to_string(),
            "https://example.com/downloads".to_string(),
        );

        assert!(broadcast);
        assert_eq!(inner.phase, "available");
        assert!(inner.downloaded_version.is_none());
        assert!(inner.installer_path.is_none());
    }
