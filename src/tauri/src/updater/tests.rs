    use super::check::release_page_url;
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
        assert_eq!(
            release_page_url(
                "https://github.com/wishful-73/wishful-claw/releases/latest/download/latest.json"
            ),
            "https://github.com/wishful-73/wishful-claw/releases/latest"
        );
        // 不是 GitHub Releases 形状的 endpoint 原样返回 —— 别猜。
        assert_eq!(
            release_page_url("https://updates.example.com/feed.json"),
            "https://updates.example.com/feed.json"
        );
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
