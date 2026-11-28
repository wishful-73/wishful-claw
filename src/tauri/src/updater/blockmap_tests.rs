//! `blockmap` 的单元测试。
//!
//! 单列一个文件不是为了好看：主模块过 500 行就会撞上 `check:file-size` 门禁，而块表的实现
//! （分块、校验、解析、拼装计划）正好贴着线，把三百多行测试堆在同一文件里等于把自己挂在
//! 门禁上。放在这里 `#[path]` 引回去，模块路径仍是 `updater::blockmap::tests`，`super::*`
//! 与私有项都能照常拿到。
//!
//! ⚠️ `include_bytes!` 的 fixture 路径是**相对本文件**解析的 —— 本文件与 `blockmap.rs` 同目录，
//! 所以路径写法与原先在 `blockmap.rs` 里时一模一样。

use super::*;

/// 与 `tests/blockmap/program.ts` 里的 `expected` 是同一份。
    const FIXTURE: &[u8] = include_bytes!("testdata/blockmap-fixture.bin");

    /// fixture 的分块序列摘要 —— 生成端算出来的值。
    const FIXTURE_SIZES_DIGEST: &str =
        "9af60a222a1e932767e06ff7f936261a63d988d214895548eac37050462f7f78";
    /// fixture 的 checksum 序列摘要。
    const FIXTURE_CHECKSUMS_DIGEST: &str =
        "4c52be10c170fe1853bbd00d97920fadae57d0114dffbdea5e36e7235e218c1b";
    const FIXTURE_BLOCKS: usize = 12;
    const FIXTURE_FIRST_SIZES: [usize; 12] = [
        14919, 16694, 29515, 32768, 29589, 32768, 22793, 28236, 24520, 11063, 17511, 1768,
    ];

    fn digest_of(parts: impl IntoIterator<Item = String>) -> String {
        let joined = parts.into_iter().collect::<Vec<_>>().join(",");
        let digest = Sha256::digest(joined.as_bytes());
        format!("{digest:x}")
    }

    /// 按生成端的切法与摘要，把一段字节变成块表。
    fn map_of(bytes: &[u8], table: &[u32; 256]) -> BlockMap {
        let sizes = split_sizes(bytes, table);
        let mut offset = 0usize;
        let mut checksums = Vec::with_capacity(sizes.len());
        for size in &sizes {
            checksums.push(block_checksum(&bytes[offset..offset + size]));
            offset += size;
        }
        BlockMap {
            checksums,
            sizes: sizes.iter().map(|size| *size as u64).collect(),
        }
    }

    #[test]
    fn table_matches_generator() {
        let table = create_table();
        // 与 `tests/blockmap/program.ts` 的 TABLE_FIRST_8 同一个数组。
        assert_eq!(
            &table[..8],
            &[
                0x510c_4619, 0xe02e_553e, 0x7bb9_8f3a, 0x0183_a8b5, 0xe633_6d1f, 0xf989_d237,
                0xba25_29d0, 0xfcfb_edbf
            ]
        );
    }

    #[test]
    fn rolling_hash_matches_generator() {
        // 按字节 0..255 顺序喂入，第 16/64/128/256 步的 hash。
        // 这四个值与生成端测试里的 `samples` 必须一致 —— 本测试锁住的是
        // 「rotate 的方向 + 移出窗口的时机」，那两处错了切点会整体漂移。
        let table = create_table();
        let mut hash: u32 = 0;
        let mut samples = Vec::new();

        for i in 0..256usize {
            hash = hash.rotate_left(1) ^ table[i];
            if i >= WINDOW {
                hash ^= table[i - WINDOW].rotate_left(OUT_SHIFT);
            }
            if matches!(i, 15 | 63 | 127 | 255) {
                samples.push(hash);
            }
        }

        assert_eq!(
            samples,
            vec![0x6d0d_d08d, 0xbbb1_720b, 0xa6eb_f6ea, 0x29ca_06a8]
        );
    }

    #[test]
    fn fixture_block_sequence_matches_generator() {
        let table = create_table();
        let sizes = split_sizes(FIXTURE, &table);

        assert_eq!(sizes.len(), FIXTURE_BLOCKS, "块数必须与生成端一致");
        assert_eq!(
            digest_of(sizes.iter().map(|size| size.to_string())),
            FIXTURE_SIZES_DIGEST,
            "分块序列漂了 —— 升级会静默退化成全量下载"
        );
        assert_eq!(&sizes[..12], &FIXTURE_FIRST_SIZES);
        assert_eq!(sizes.iter().sum::<usize>(), FIXTURE.len(), "不漏字节");
    }

    #[test]
    fn fixture_checksums_match_generator() {
        let table = create_table();
        let sizes = split_sizes(FIXTURE, &table);
        let mut offset = 0usize;
        let mut checksums = Vec::with_capacity(sizes.len());

        for size in sizes {
            checksums.push(block_checksum(&FIXTURE[offset..offset + size]));
            offset += size;
        }

        assert_eq!(digest_of(checksums), FIXTURE_CHECKSUMS_DIGEST);
    }

    #[test]
    fn index_hits_every_block_of_itself() {
        let table = create_table();
        let index = index_blocks(FIXTURE, &table);
        let sizes = split_sizes(FIXTURE, &table);

        assert_eq!(index.len(), sizes.len(), "自索引应命中全部块");
        assert!(index.contains_key(&block_checksum(&FIXTURE[..sizes[0]])));
    }

    #[test]
    fn local_change_keeps_most_blocks_reusable() {
        // 差分到底省不省流量，全看这条。改 16 KiB，至少七成字节必须仍能复用。
        let table = create_table();
        let mut mutated = FIXTURE.to_vec();
        let at = mutated.len() / 2;
        for i in 0..16 * 1024 {
            if at + i < mutated.len() {
                mutated[at + i] = ((i * 97 + 13) & 0xff) as u8;
            }
        }

        let before = index_blocks(FIXTURE, &table);
        let after_index = index_blocks(&mutated, &table);
        let reused: usize = after_index
            .iter()
            .filter(|(checksum, (_, size))| before.contains_key(*checksum) && *size > 0)
            .map(|(_, (_, size))| *size)
            .sum();

        let ratio = reused as f64 / mutated.len() as f64;
        assert!(ratio > 0.7, "复用率过低：{:.1}%", ratio * 100.0);
    }

    #[test]
    fn plan_without_old_package_fetches_everything_as_one_range() {
        // 全新安装的用户没有旧包。这时应该只有一个 Range 请求 ——
        // 1850 个块就是 1850 次往返，光延迟就把省下的流量赔回去。
        let table = create_table();
        let sizes = split_sizes(FIXTURE, &table);
        let mut offset = 0usize;
        let mut checksums = Vec::new();
        for size in &sizes {
            checksums.push(block_checksum(&FIXTURE[offset..offset + size]));
            offset += size;
        }
        let block_map = BlockMap {
            checksums,
            sizes: sizes.iter().map(|s| *s as u64).collect(),
        };

        let ops = plan_transfer(&block_map, &HashMap::new());

        assert_eq!(ops.len(), 1, "应合并成一个下行区间");
        match ops[0] {
            BlockOp::Fetch { target, size } => {
                assert_eq!(target, 0);
                assert_eq!(size, FIXTURE.len() as u64);
            }
            other => panic!("应当是 Fetch，实得 {other:?}"),
        }
    }

    #[test]
    fn plan_with_identical_old_package_copies_everything() {
        let table = create_table();
        let index = index_blocks(FIXTURE, &table);
        let sizes = split_sizes(FIXTURE, &table);
        let mut offset = 0usize;
        let mut checksums = Vec::new();
        for size in &sizes {
            checksums.push(block_checksum(&FIXTURE[offset..offset + size]));
            offset += size;
        }
        let block_map = BlockMap {
            checksums,
            sizes: sizes.iter().map(|s| *s as u64).collect(),
        };

        let ops = plan_transfer(&block_map, &index);

        assert!(
            ops.iter().all(|op| matches!(op, BlockOp::Copy { .. })),
            "完全相同的旧包应当全是本地拷贝，零下行"
        );
        assert_eq!(ops.len(), sizes.len());
    }

    #[test]
    fn plan_merges_adjacent_missing_blocks() {
        // 缺中间连着两块：应当合成一个 Fetch，而不是两个。
        let block_map = BlockMap {
            checksums: vec![
                "a".to_string(),
                "b".to_string(),
                "c".to_string(),
                "d".to_string(),
            ],
            sizes: vec![10, 10, 10, 10],
        };

        let mut index = HashMap::new();
        index.insert("a".to_string(), (0usize, 10usize));
        index.insert("d".to_string(), (0usize, 10usize));

        let ops = plan_transfer(&block_map, &index);

        assert_eq!(ops.len(), 3, "Copy / 合并后的 Fetch / Copy");
        assert_eq!(ops[1], BlockOp::Fetch { target: 10, size: 20 });
        assert_eq!(
            ops[0],
            BlockOp::Copy {
                target: 0,
                source: 0,
                size: 10
            }
        );
        assert_eq!(
            ops[2],
            BlockOp::Copy {
                target: 30,
                source: 0,
                size: 10
            }
        );
    }

    #[test]
    fn plan_treats_size_mismatch_as_missing() {
        // checksum 相同但块长不同 —— 理论上不会发生，真发生就是拼坏包。
        let block_map = BlockMap {
            checksums: vec!["x".to_string()],
            sizes: vec![20],
        };
        let mut index = HashMap::new();
        index.insert("x".to_string(), (0usize, 10usize));

        let ops = plan_transfer(&block_map, &index);
        assert_eq!(ops, vec![BlockOp::Fetch { target: 0, size: 20 }]);
    }

    #[test]
    fn assembling_ops_reproduces_new_package() {
        // 整套差分唯一的正确性契约：按 ops 的**执行顺序**把字节拼回去，
        // 结果必须与新包逐字节相同。`sha512` 只会在装完才发现不对，
        // 而那时已经浪费了比全量更多的时间 —— 所以钉在这里。
        let table = create_table();

        let new_package = FIXTURE.to_vec();
        // 旧包 = 新包中部改 40 KiB。跨 2~3 个块，让 Copy 与 Fetch 交错出现：
        // 只测全命中或全缺失，都盖不住「顺序」这条契约。
        let mut old_package = new_package.clone();
        let mid = old_package.len() / 2;
        for (i, byte) in old_package[mid..mid + 40 * 1024].iter_mut().enumerate() {
            *byte = (i as u8).wrapping_mul(31).wrapping_add(7);
        }

        let new_map = map_of(&new_package, &table);
        let old_index = index_blocks(&old_package, &table);
        let ops = plan_transfer(&new_map, &old_index);

        let mut assembled = vec![0u8; new_map.total_size() as usize];
        for op in &ops {
            match *op {
                BlockOp::Copy {
                    target,
                    source,
                    size,
                } => {
                    let from = source as usize;
                    let span = target as usize..target as usize + size as usize;
                    assembled[span].copy_from_slice(&old_package[from..from + size as usize]);
                }
                BlockOp::Fetch { target, size } => {
                    // 测试里「下载」= 照抄新包对应区间，模拟服务端返回的内容。
                    let from = target as usize;
                    let span = target as usize..target as usize + size as usize;
                    assembled[span].copy_from_slice(&new_package[from..from + size as usize]);
                }
            }
        }

        assert_eq!(assembled, new_package, "按 ops 拼出来的包必须与新包逐字节相同");
        assert!(
            ops.iter().any(|op| matches!(op, BlockOp::Fetch { .. }))
                && ops.iter().any(|op| matches!(op, BlockOp::Copy { .. })),
            "构造必须同时有命中与缺失，否则这条测试没测到顺序"
        );
    }

    #[test]
    fn parse_rejects_garbage() {
        assert!(parse(b"not gzip").is_err(), "非 gzip 必须报错而不是 panic");
    }

    #[test]
    fn parse_round_trips_generator_output() {
        // 用 fixture 现造一份与生成端同形的块表，走完整 parse 路径。
        let table = create_table();
        let sizes = split_sizes(FIXTURE, &table);
        let mut offset = 0usize;
        let mut checksums = Vec::new();
        for size in &sizes {
            checksums.push(block_checksum(&FIXTURE[offset..offset + size]));
            offset += size;
        }

        let json = format!(
            r#"{{"version":"2","files":[{{"name":"file","offset":0,"checksums":{},"sizes":{}}}]}}"#,
            serde_json::to_string(&checksums).unwrap(),
            serde_json::to_string(&sizes).unwrap()
        );
        let compressed = {
            use flate2::write::GzEncoder;
            use flate2::Compression;
            use std::io::Write as _;
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(json.as_bytes()).unwrap();
            encoder.finish().unwrap()
        };

        let parsed = parse(&compressed).expect("生成端形状必须能被解析");
        assert_eq!(parsed.sizes, sizes.iter().map(|s| *s as u64).collect::<Vec<_>>());
        assert_eq!(parsed.total_size(), FIXTURE.len() as u64);
        assert!(!parsed.checksums.is_empty());
    }
