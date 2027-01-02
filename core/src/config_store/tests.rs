    use super::*;
    use crate::config::random_b64url;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dsh-remote-store-{}-{}-{}",
            tag,
            std::process::id(),
            random_b64url(4)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

        /// Derived copies belong to the resolved base; these cases keep the config
    /// in its own directory, so that directory plays the base's role.
    fn backups_of(path: &Path) -> PathBuf {
        let dir = path.parent().unwrap_or_else(|| Path::new("."));
        crate::paths::backups_in(dir)
    }
    fn write_doc(dir: &Path, text: &str) -> PathBuf {
        let path = dir.join(crate::paths::CONFIG_FILE);
        fs::write(&path, text).unwrap();
        path
    }

    /// The base a run would use, as the selection would hand it over.
    fn base_at(dir: &Path) -> crate::paths::Paths {
        crate::paths::Paths::at(dir.to_path_buf())
    }

    /// Write a config into a home's own base: that is the only place this build
    /// reads a home config from.
    fn write_home_doc(home: &Path, text: &str) -> PathBuf {
        let base = crate::paths::home_base(home);
        fs::create_dir_all(&base).unwrap();
        write_doc(&base, text)
    }

    fn valid_doc(port: u16, ttl: u32) -> String {
        serde_json::to_string(&json!({
            "version": 1,
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "config": {
                "enabled": true,
                "port": port,
                "bind": ["auto"],
                "accessCodeEnabled": true,
                "accessCode": "123456",
                "pairTtlMinutes": ttl,
                "deviceMaxAgeDays": 30,
                "logLevel": "info",
                "upstream": "",
                "publicBaseUrl": "",
                "publicBaseUrls": [],
                "allowPublicAccessCode": false,
                "tunnelScript": "",
                "tunnelPwsh": "",
                "tunnels": [],
                "publicLabels": {},
                "keepAwake": false
            }
        }))
        .unwrap()
    }

    #[test]
    fn revision_is_prefixed_sha256_hex_of_raw_bytes() {
        assert_eq!(
            revision_of(b"abc"),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn bom_is_tolerated_on_read_and_dropped_only_on_write() {
        let dir = temp_dir("bom");
        let raw = format!(
            "\u{feff}{}",
            serde_json::to_string(&json!({
                "version": 1,
                "config": { "port": 18765, "accessCode": "123456", "note": {"keep": [1, 2]} }
            }))
            .unwrap()
        );
        let path = write_doc(&dir, &raw);
        let disk = read_disk(&path);
        let doc = match disk.kind {
            DiskKind::Valid(doc) => doc,
            other => panic!("expected valid BOM doc, got {other:?}"),
        };
        assert!(doc.had_bom);
        assert_eq!(doc.config.port, 18765);
        assert_eq!(doc.revision, revision_of(raw.as_bytes()));
        assert_eq!(preserved_unknown_keys(&doc), vec!["config.note".to_string()]);

        // Reading/startup with no auto changes never rewrites the BOM file.
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(!started.invalid_mode);
        assert_eq!(started.active_revision, revision_of(raw.as_bytes()));
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());

        // A real write emits UTF-8 without BOM; the backup keeps the original.
        let res = commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
           )
        .unwrap();
        assert!(res.changed);
        let new_raw = fs::read(&path).unwrap();
        assert!(!new_raw.starts_with(&[0xEF, 0xBB, 0xBF]));
        let reparsed = parse_doc_bytes(new_raw).unwrap();
        assert!(!reparsed.had_bom);
        assert_eq!(reparsed.config.pair_ttl_minutes, 45);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn invalid_document_is_never_overwritten_and_enters_safe_mode() {
        let dir = temp_dir("invalid");
        let raw = "{\n  \"config\": {\n    \"port\": 18765,\n  }\n}\n";
        let path = write_doc(&dir, raw);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        fs::write(&ov, "{\"enabled\":true}").unwrap();

        let disk = read_disk(&path);
        match &disk.kind {
            DiskKind::Invalid(pe) => {
                assert!(pe.line >= 4, "line = {}", pe.line);
                assert!(pe.column >= 1);
                assert!(!pe.message.contains("18765"));
            }
            other => panic!("expected invalid, got {other:?}"),
        }
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(started.invalid_mode);
        assert!(started.parse_error.is_some());
        assert!(started.config.access_code.is_empty(), "safe mode must not generate an access code");
        assert!(!started.config.keep_awake, "safe mode must not adopt the override");
        assert!(!started.keep_awake_override_active);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes(), "invalid file must stay byte-identical");
        let copy = started.corrupt_copy.expect("corrupt copy");
        assert_eq!(fs::read(&copy).unwrap(), raw.as_bytes());
        let name = copy.file_name().unwrap().to_string_lossy().to_string();
        assert!(name.starts_with("config.corrupt-"));
        assert!(name.ends_with(".json"));
        assert!(list_backups(&backups_of(&path)).is_empty());

        // Writes are refused and never fall back to an override for bad JSON.
        assert!(persist_keep_awake_standalone(&backups_of(&path), &path, &ov, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(!ov.exists() || fs::read_to_string(&ov).unwrap().contains("true"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn structural_errors_and_alias_conflicts_are_invalid_without_leaking_values() {
        let dir = temp_dir("invalid-shapes");
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let path = write_doc(&dir, "[1, 2, 3]");
        assert!(matches!(read_disk(&path).kind, DiskKind::Invalid(_)));
        fs::write(&path, r#"{"version":1,"config":"nope"}"#).unwrap();
        assert!(matches!(read_disk(&path).kind, DiskKind::Invalid(_)));
        fs::write(
            &path,
            r#"{"version":1,"config":{"accessCode":123456789,"port":18765}}"#,
        )
        .unwrap();
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(started.invalid_mode);
        let pe = started.parse_error.unwrap();
        assert!(!pe.message.contains("123456789"), "type errors must not echo the value");
        assert!(!pe.message.contains("18765"));

        // Same alias value is tolerated; conflicting alias values are invalid.
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelScript":"C:\\a.ps1","tunnelScript":"C:\\a.ps1"}}"#,
        )
        .unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(doc) => doc,
            other => panic!("same-value alias must be valid, got {other:?}"),
        };
        assert!(doc.had_alias);
        assert_eq!(doc.config.tunnel_script, "C:\\a.ps1");
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelScript":"C:\\a.ps1","tunnelScript":"C:\\b.ps1"}}"#,
        )
        .unwrap();
        match read_disk(&path).kind {
            DiskKind::Invalid(pe) => assert!(pe.message.contains("hkTunnelScript")),
            other => panic!("conflicting aliases must be invalid, got {other:?}"),
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unknown_keys_survive_patch_roundtrip_and_same_value_is_noop() {
        let dir = temp_dir("unknown");
        let raw = serde_json::to_string(&json!({
            "version": 0,
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "customTop": {"keepMe": true},
            "config": {
                "port": 18765,
                "accessCode": "123456",
                "customNote": "keep me",
                "customObj": {"a": [1, 2, 3]},
                "keepAwake": false
            }
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert_eq!(
            preserved_unknown_keys(&doc),
            vec![
                "config.customNote".to_string(),
                "config.customObj".to_string(),
                "top.customTop".to_string()
            ]
        );
        let res = commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
               )
        .unwrap();
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        assert!(saved["updatedAt"].is_string());
        assert_eq!(saved["customTop"]["keepMe"], true);
        assert_eq!(saved["config"]["customNote"], "keep me");
        assert_eq!(saved["config"]["customObj"]["a"], json!([1, 2, 3]));
        assert_eq!(saved["config"]["port"], 18765);
        assert_eq!(saved["config"]["pairTtlMinutes"], 45);
        // Round-trip: the written bytes re-parse to exactly the returned config.
        let reparsed = parse_doc_bytes(fs::read(&path).unwrap()).unwrap();
        assert_eq!(reparsed.config, res.config);
        assert_eq!(res.revision, revision_of(&fs::read(&path).unwrap()));

        // Same value again: byte-idempotent no-op, no new backup.
        let backups_before = list_backups(&backups_of(&path)).len();
        let bytes_before = fs::read(&path).unwrap();
        let again = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        let noop = commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Existing(again),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        assert!(!noop.changed);
        assert_eq!(fs::read(&path).unwrap(), bytes_before);
        assert_eq!(list_backups(&backups_of(&path)).len(), backups_before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn flat_document_wraps_original_disk_keys_and_normalizes_aliases() {
        let dir = temp_dir("flat");
        let raw = serde_json::to_string(&json!({
            "version": 1,
            "port": 19000,
            "accessCode": "654321",
            "bind": [" auto "],
            "hkTunnelScript": "C:\\old\\start-tunnel.ps1",
            "hkTunnelPwsh": "pwsh.exe",
            "customFlat": {"x": 1}
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert!(!doc.nested);
        assert_eq!(doc.config.tunnel_script, "C:\\old\\start-tunnel.ps1");
        assert_eq!(doc.config.tunnel_pwsh, "pwsh.exe");
        assert_eq!(preserved_unknown_keys(&doc), vec!["config.customFlat".to_string()]);
        let res = commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("port").is_none());
        assert!(saved.get("hkTunnelScript").is_none());
        assert!(saved.get("customFlat").is_none());
        let cfg = saved["config"].as_object().unwrap();
        assert_eq!(cfg["port"], 19000);
        assert_eq!(cfg["accessCode"], "654321");
        // Untouched disk values stay as originally written; patched fields
        // are written normalized, and reading always normalizes.
        assert_eq!(cfg["bind"], json!([" auto "]));
        assert_eq!(res.config.bind, vec!["auto".to_string()]);
        assert_eq!(cfg["tunnelScript"], "C:\\old\\start-tunnel.ps1");
        assert_eq!(cfg["tunnelPwsh"], "pwsh.exe");
        assert!(cfg.get("hkTunnelScript").is_none());
        assert!(cfg.get("hkTunnelPwsh").is_none());
        assert_eq!(cfg["customFlat"], json!({"x": 1}));
        // Flat wrapping uses only original disk keys: absent defaults (such as
        // upstream) are not injected from memory or the environment.
        assert!(cfg.get("upstream").is_none());
        assert_eq!(cfg["pairTtlMinutes"], 45);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());

        // Duplicate same-value alias: canonical wins and alias is dropped.
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelPwsh":"pwsh.exe","tunnelPwsh":"pwsh.exe","accessCode":"123456"}}"#,
        )
        .unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved["config"].get("hkTunnelPwsh").is_none());
        assert_eq!(saved["config"]["tunnelPwsh"], "pwsh.exe");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backups_keep_the_five_newest() {
        let dir = temp_dir("backups");
        let path = write_doc(&dir, &valid_doc(18765, 10));
        let mut backup_paths: Vec<PathBuf> = Vec::new();
        for i in 1..=8u32 {
            let doc = match read_disk(&path).kind {
                DiskKind::Valid(d) => d,
                other => panic!("expected valid, got {other:?}"),
            };
            let res = commit_patch(
                &backups_of(&path),
                &path,
                DocBase::Existing(doc),
                &[("pairTtlMinutes".to_string(), json!(10 + i))],
            )
            .unwrap();
            backup_paths.push(res.backup_path.unwrap());
        }
        let remaining = list_backups(&backups_of(&path));
        assert_eq!(remaining.len(), MAX_BACKUPS);
        assert_eq!(remaining.last().unwrap(), backup_paths.last().unwrap());
        assert!(!backup_paths[0].exists(), "oldest backup must be pruned");
        assert!(!backup_paths[2].exists());
        assert!(backup_paths[3].exists());
        let newest: Value = serde_json::from_slice(&fs::read(remaining.last().unwrap()).unwrap()).unwrap();
        assert_eq!(newest["config"]["pairTtlMinutes"], 17);
        let current: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(current["config"]["pairTtlMinutes"], 18);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_base_rebuilds_document_without_backup() {
        let dir = temp_dir("missing");
        let path = dir.join(crate::paths::CONFIG_FILE);
        let active_raw = serde_json::to_vec(&json!({
            "version": 1,
            "config": {
                "port": 18765,
                "accessCode": "123456",
                "customNote": "keep me"
            }
        }))
        .unwrap();
        assert!(!path.exists());
        let res = commit_patch(
            &backups_of(&path),
            &path,
            DocBase::Missing(active_raw),
            &[("port".to_string(), json!(19001))],
        )
        .unwrap();
        assert!(res.changed);
        assert!(path.exists());
        assert!(res.backup_path.is_none());
        assert!(list_backups(&backups_of(&path)).is_empty());
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["port"], 19001);
        assert_eq!(saved["config"]["customNote"], "keep me");
        assert_eq!(saved["config"]["accessCode"], "123456");
        assert_eq!(res.config.port, 19001);
        assert_eq!(res.revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_missing_creates_file_with_empty_upstream() {
        let dir = temp_dir("startup-missing");
        let path = dir.join(crate::paths::CONFIG_FILE);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(!started.invalid_mode);
        assert!(path.exists());
        assert!(started.config.upstream.is_empty());
        assert!(is_digits6(&started.config.access_code));
        assert_eq!(started.active_revision, revision_of(&fs::read(&path).unwrap()));
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        assert_eq!(saved["config"]["upstream"], "");
        assert_eq!(saved["config"]["accessCode"], started.config.access_code);
        assert!(saved["updatedAt"].is_string());
        assert_eq!(saved["config"]["port"], 18765);
        assert!(list_backups(&backups_of(&path)).is_empty());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_generates_empty_access_code_without_touching_upstream() {
        let dir = temp_dir("startup-code");
        let raw = r#"{"version":1,"config":{"port":18765,"accessCodeEnabled":true,"accessCode":"","customNote":1}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(!started.invalid_mode);
        assert!(is_digits6(&started.config.access_code), "missing code is generated");
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["accessCode"], started.config.access_code);
        assert!(saved["config"].get("upstream").is_none(), "upstream must not be introduced");
        assert_eq!(saved["config"]["customNote"], 1);
        let backup = list_backups(&backups_of(&path)).pop().unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        assert_eq!(started.active_revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_readonly_keeps_override_and_writable_adopts_it() {
        let dir = temp_dir("startup-override");
        let raw = valid_doc(18765, 30);
        let path = write_doc(&dir, &raw);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        fs::write(&ov, "{\"enabled\":true}").unwrap();

        // Read-only home: override stays the effective keepAwake, no writes.
        let ro = load_startup_config(&path, &ov, &backups_of(&path), false);
        assert!(ro.config.keep_awake);
        assert!(ro.keep_awake_override_active);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert_eq!(crate::config::read_keep_awake_override(&ov), Some(true));
        assert!(list_backups(&backups_of(&path)).is_empty());

        // Writable: one transaction adopts it and removes the override.
        let rw = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(rw.config.keep_awake);
        assert!(!rw.keep_awake_override_active);
        assert!(!ov.exists());
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(saved["config"]["port"], 18765);
        assert!(!list_backups(&backups_of(&path)).is_empty());
        assert_eq!(rw.active_revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn port_zero_is_not_rewritten_by_startup_and_pending_fields_are_normalized() {
        let dir = temp_dir("port-zero");
        let raw = r#"{"version":1,"config":{"port":0,"accessCode":"123456","bind":[" auto "],"publicBaseUrls":["https://x.test/path"],"publicLabels":{"*.Example.COM.":"Label"},"pairTtlMinutes":30,"keepAwake":false}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let started = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(!started.invalid_mode);
        assert_eq!(started.config.port, 0, "requested port must not be rewritten");
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&backups_of(&path)).is_empty());

        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        // A legal old file with un-normalized spellings is already in sync.
        let active = doc.config.clone();
        assert!(pending_fields(&doc.config, &active, false).is_empty());
        assert_eq!(lan_access(&doc.config), "auto");

        // Any single live or restart field difference is reported.
        let mut live_changed = active.clone();
        live_changed.pair_ttl_minutes = 60;
        assert_eq!(pending_fields(&doc.config, &live_changed, false), vec!["pairTtlMinutes"]);
        let mut restart_changed = active.clone();
        restart_changed.port = 19000;
        assert_eq!(pending_fields(&doc.config, &restart_changed, false), vec!["port"]);
        assert_eq!(restart_field_diff(&active, &restart_changed), vec!["port"]);

        // keepAwake is excluded while a read-only override is effective.
        let mut override_changed = active.clone();
        override_changed.keep_awake = !active.keep_awake;
        assert_eq!(pending_fields(&doc.config, &override_changed, false), vec!["keepAwake"]);
        assert!(pending_fields(&doc.config, &override_changed, true).is_empty());

        // persisted upstream values compare directly (env fallback never enters).
        let mut upstream_changed = active.clone();
        upstream_changed.upstream = "http://127.0.0.1:9".to_string();
        assert_eq!(pending_fields(&doc.config, &upstream_changed, false), vec!["upstream"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn canonicalize_for_apply_migrates_flat_doc_only_once() {
        let dir = temp_dir("apply-flat");
        let raw = r#"{"version":1,"port":19000,"accessCode":"123456","hkTunnelScript":"C:\\a.ps1","customFlat":7,"pairTtlMinutes":40}"#;
        let path = write_doc(&dir, raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        let res = canonicalize_for_apply(&backups_of(&path), &path, &doc).unwrap().expect("flat doc is migrated");
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("port").is_none());
        assert_eq!(saved["config"]["port"], 19000);
        assert_eq!(saved["config"]["tunnelScript"], "C:\\a.ps1");
        assert_eq!(saved["config"]["customFlat"], 7);
        assert_eq!(saved["config"]["pairTtlMinutes"], 40);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());

        let doc2 = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert!(
            canonicalize_for_apply(&backups_of(&path), &path, &doc2).unwrap().is_none(),
            "second run is a no-op"
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_atomic_replaces_cleans_up_and_fails_safely() {
        let dir = temp_dir("atomic");
        let path = dir.join("file.json");
        crate::config::write_atomic_bytes(&path, b"one").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"one");
        crate::config::write_atomic_bytes(&path, b"two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");

        // A target that cannot be replaced must fail without leaving temp files
        // or touching the existing directory.
        let dir_target = dir.join("as-dir");
        fs::create_dir(&dir_target).unwrap();
        assert!(crate::config::write_atomic_bytes(&dir_target, b"x").is_err());
        assert!(dir_target.is_dir());
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
        fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn unix_writes_are_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let path = dir.join("file.json");
        crate::config::write_atomic_bytes(&path, b"secret").unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keep_awake_falls_back_to_override_and_refuses_bad_files() {
        let dir = temp_dir("keep-awake");
        let path = write_doc(&dir, &valid_doc(18765, 30));
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let before = fs::read(&path).unwrap();
        persist_keep_awake_with_failing_commit(&path, &ov, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), before, "failed write must not touch the file");
        assert_eq!(crate::config::read_keep_awake_override(&ov), Some(true));

        // A later successful toggle writes the config and clears the override.
        persist_keep_awake_standalone(&backups_of(&path), &path, &ov, true).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(crate::config::read_keep_awake_override(&ov), None);

        // Corrupt/missing configs refuse without writing an override.
        let corrupt = "{ \"config\": { \"keepAwake\": false, } }";
        fs::write(&path, corrupt).unwrap();
        assert!(persist_keep_awake_standalone(&backups_of(&path), &path, &ov, true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), corrupt);
        assert!(!ov.exists());
        assert!(persist_keep_awake_standalone(&crate::paths::backups_in(&dir), &dir.join("missing.json"), &ov, true).is_err());
        assert!(!ov.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn field_derivations_lan_access_labels_and_digits() {
        let cfg = |bind: &[&str]| Config {
            bind: bind.iter().map(|s| s.to_string()).collect(),
            ..Config::default()
        };
        assert_eq!(lan_access(&cfg(&["auto"])), "auto");
        assert_eq!(lan_access(&cfg(&["127.0.0.1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["::1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["0.0.0.0"])), "custom");
        assert_eq!(lan_access(&cfg(&["127.0.0.1", "::1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["auto", "127.0.0.1"])), "custom");
        assert_eq!(lan_access(&cfg(&["192.168.1.10"])), "custom");
        assert!(is_digits6("012345"));
        assert!(!is_digits6("12345"));
        assert!(!is_digits6("12345a"));
        assert!(!is_digits6("１２３４５６"));
        let meta = access_meta(&Config { access_code: "123456".into(), ..Config::default() });
        assert_eq!(meta["configured"], true);
        assert_eq!(meta["length"], 6);
        assert_eq!(meta["format"], "digits6");
        let custom = access_meta(&Config { access_code: "abc".into(), ..Config::default() });
        assert_eq!(custom["format"], "custom");
        assert_eq!(custom["length"], 3);
        let empty = access_meta(&Config::default());
        assert_eq!(empty["configured"], false);
        assert_eq!(empty["length"], 0);
    }

    #[test]
    fn semantic_validation_rejects_bad_upstream_and_bind() {
        let mut cfg = Config::default().normalize();
        cfg.upstream = "https://bad.example".to_string();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "upstream");
        cfg.upstream = "http://127.0.0.1:5433".to_string();
        assert!(validate_effective(&cfg).is_ok());
        cfg.upstream = "not a url".to_string();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "upstream");

        let mut cfg = Config::default().normalize();
        cfg.bind = vec!["bad.host".to_string()];
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");
        cfg.bind = vec!["127.0.0.1".into(), "::1".into(), "0.0.0.0".into(), "auto".into()];
        assert!(validate_effective(&cfg).is_ok());
        cfg.bind = (0..17).map(|_| "auto".to_string()).collect();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");
        cfg.bind = vec![];
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");

        // Transaction validation refuses to write while an invalid field is on disk.
        let dir = temp_dir("semantic");
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let raw = serde_json::to_string(&json!({
            "version": 1,
            "config": {"port": 18765, "accessCode": "123456", "upstream": "https://bad.example"}
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let err = commit_patch(&backups_of(&path), &path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Semantic(ref e) if e.field == "upstream"), "{err:?}");
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&backups_of(&path)).is_empty());
        assert!(persist_keep_awake_standalone(&backups_of(&path), &path, &ov, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(!ov.exists());

        fs::write(&path, r#"{"version":1,"config":{"bind":["bad.host"],"accessCode":"123456"}}"#).unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let err = commit_patch(&backups_of(&path), &path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Semantic(ref e) if e.field == "bind"), "{err:?}");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn commit_patch_cas_rejects_external_changes_and_missing_clobber() {
        let dir = temp_dir("cas");
        let path = write_doc(&dir, &valid_doc(18765, 30));
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let external = valid_doc(18765, 77);
        fs::write(&path, &external).unwrap();
        let err = commit_patch(&backups_of(&path), &path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Conflict { .. }), "{err:?}");
        assert_eq!(fs::read(&path).unwrap(), external.as_bytes());
        assert!(list_backups(&backups_of(&path)).is_empty(), "CAS happens before any backup");

        // Missing rebuild uses create_new: a concurrently recreated file wins.
        let rebuilt_path = dir.join("rebuilt.json");
        let active_raw =
            serde_json::to_vec(&json!({"version": 1, "config": {"port": 18765, "accessCode": "123456"}})).unwrap();
        let external_missing = br#"{"version":1,"config":{"port":20000,"accessCode":"999999"}}"#.to_vec();
        fs::write(&rebuilt_path, &external_missing).unwrap();
        let err =
            commit_patch(&backups_of(&rebuilt_path), &rebuilt_path, DocBase::Missing(active_raw), &[("port".to_string(), json!(19001))]).unwrap_err();
        match err {
            StoreError::Conflict { revision } => assert_eq!(revision, revision_of(&external_missing)),
            other => panic!("expected conflict, got {other:?}"),
        }
        assert_eq!(fs::read(&rebuilt_path).unwrap(), external_missing);
        let err = write_new_document(&rebuilt_path, &Config::default().normalize()).unwrap_err();
        assert!(matches!(err, StoreError::Conflict { .. }), "{err:?}");
        assert_eq!(fs::read(&rebuilt_path).unwrap(), external_missing);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_readonly_empty_access_code_stays_empty_and_writable_generates() {
        let dir = temp_dir("startup-ro-code");
        let raw = r#"{"version":1,"config":{"port":18765,"accessCodeEnabled":true,"accessCode":"","customNote":1}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let ro = load_startup_config(&path, &ov, &backups_of(&path), false);
        assert!(!ro.invalid_mode);
        assert_eq!(ro.config.access_code, "", "read-only home must not invent an in-memory code");
        assert!(ro.config.access_code_enabled);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&backups_of(&path)).is_empty());
        assert!(ro.warnings.iter().any(|w| w.contains("access-code-unavailable")));
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        assert!(
            pending_fields(&doc.config, &ro.config, false).is_empty(),
            "empty code must not show up as permanent external-change"
        );

        let rw = load_startup_config(&path, &ov, &backups_of(&path), true);
        assert!(is_digits6(&rw.config.access_code), "writable home generates and persists a code");
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["accessCode"], rw.config.access_code);
        assert_eq!(saved["config"]["customNote"], 1);
        let backup = list_backups(&backups_of(&path)).pop().unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn effective_config_path_seeds_writable_data_dir_from_valid_home() {
        let root = temp_dir("cfg-seed");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let raw = valid_doc(18888, 45);
        let home_config = write_home_doc(&home, &raw);
        let data_config = data.join(crate::paths::CONFIG_FILE);

        let picked = resolve_effective_config_path(&base_at(&data), &home);

        assert_eq!(picked, data_config);
        assert_eq!(fs::read(&picked).unwrap(), raw.as_bytes());
        assert_eq!(fs::read(&home_config).unwrap(), raw.as_bytes(), "home seed must not be modified");
        assert!(probe_writable(&picked));

        // The migrated copy is a normal writable startup config: a prior
        // read-only keepAwake override is adopted and then removed.
        let override_path = data.join(crate::paths::KEEP_AWAKE_FILE);
        crate::config::write_keep_awake_override(&override_path, true).unwrap();
        let startup = load_startup_config(&picked, &override_path, &backups_of(&picked), probe_writable(&picked));
        assert!(startup.config.keep_awake);
        assert!(!startup.keep_awake_override_active);
        assert!(!override_path.exists());
        assert!(startup.warnings.is_empty(), "{:?}", startup.warnings);
        let saved: Value = serde_json::from_slice(&fs::read(&picked).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(saved["config"]["accessCode"], "123456");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_prefers_existing_data_copy_and_leaves_home_alone() {
        let root = temp_dir("cfg-keep-data");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_raw = valid_doc(18888, 45);
        let data_raw = valid_doc(19999, 60);
        write_home_doc(&home, &home_raw);
        let data_config = write_doc(&data, &data_raw);

        let picked = resolve_effective_config_path(&base_at(&data), &home);

        assert_eq!(picked, data_config);
        assert_eq!(fs::read(&data_config).unwrap(), data_raw.as_bytes());
        fs::remove_dir_all(&root).ok();
    }

    /// A home another account can write can hold a config with a known access
    /// code; pairing with it would put a device into the trusted state
    /// directory. Such a document is neither adopted nor seeded, and a damaged
    /// one there does not turn the run into safe mode either. Only a mode a
    /// second account can write makes a home untrusted here: a link to a
    /// directory this user controls is still this user's home.
    #[cfg(unix)]
    #[test]
    fn effective_config_path_ignores_a_config_in_an_untrusted_home() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("cfg-untrusted-home");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_config = write_home_doc(&home, &valid_doc(18888, 45));
        fs::set_permissions(&home, fs::Permissions::from_mode(0o777)).unwrap();
        let data_config = data.join(crate::paths::CONFIG_FILE);

        assert_eq!(resolve_effective_config_path(&base_at(&data), &home), data_config);
        assert!(!data_config.exists(), "nothing may be seeded out of an untrusted home");

        fs::write(&home_config, "{ not json").unwrap();
        assert_eq!(
            resolve_effective_config_path(&base_at(&data), &home),
            data_config,
            "nor may its damaged file become the effective config"
        );
        fs::remove_dir_all(&root).ok();
    }

    /// A home reached through a directory link or junction is still this user's
    /// home, so its valid config seeds the writable data directory: refusing it
    /// would drop the access code and every paired device on a linked home.
    #[test]
    fn effective_config_path_seeds_from_a_linked_home() {
        let root = temp_dir("cfg-linked-home");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_raw = valid_doc(18888, 45);
        write_home_doc(&home, &home_raw);
        let Some(alias) = crate::test_support::alias_to(&home) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            fs::remove_dir_all(&root).ok();
            return;
        };
        let data_config = data.join(crate::paths::CONFIG_FILE);

        assert_eq!(resolve_effective_config_path(&base_at(&data), &alias), data_config);
        assert_eq!(
            fs::read(&data_config).unwrap(),
            home_raw.as_bytes(),
            "the linked home is still ours to seed from"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_does_not_seed_invalid_or_missing_home() {
        let root = temp_dir("cfg-no-seed");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_config = write_home_doc(&home, "{ not json");

        let picked = resolve_effective_config_path(&base_at(&data), &home);
        assert_eq!(picked, home_config, "an invalid home config stays the effective path");
        assert!(!data.join(crate::paths::CONFIG_FILE).exists());

        fs::remove_file(&home_config).unwrap();
        let picked = resolve_effective_config_path(&base_at(&data), &home);
        assert_eq!(picked, data.join(crate::paths::CONFIG_FILE));
        assert!(!picked.exists(), "missing config is created by startup in the data dir");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_uses_the_home_base_directly() {
        let root = temp_dir("cfg-same-home");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let raw = valid_doc(18765, 30);
        let home_config = write_home_doc(&home, &raw);

        assert_eq!(
            resolve_effective_config_path(&base_at(&crate::paths::home_base(&home)), &home),
            home_config,
            "the home layer is its own base: nothing is copied anywhere"
        );
        assert_eq!(fs::read(&home_config).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&root).ok();
    }

    /// A migration that could not finish leaves the old document in the home
    /// root. Starting must adopt those bytes, not mint a new access code beside
    /// a perfectly good config.
    #[test]
    fn a_base_without_config_adopts_the_old_home_document() {
        let root = temp_dir("cfg-adopt-legacy");
        let home = root.join("home");
        fs::create_dir_all(crate::paths::home_base(&home)).unwrap();
        let raw = valid_doc(18765, 30);
        fs::write(home.join("remote-control-config.json"), &raw).unwrap();

        let picked = resolve_effective_config_path(&base_at(&crate::paths::home_base(&home)), &home);

        assert_eq!(picked, crate::paths::home_config(&home), "the seed lands in the base");
        assert_eq!(fs::read(&picked).unwrap(), raw.as_bytes(), "with the old bytes");
        fs::remove_dir_all(&root).ok();
    }

    /// A migration blocked by a file sitting at the base name is the ordinary
    /// failure: the base never comes into existence. The document left in the
    /// home root is still the one in effect, so the access code must survive.
    #[test]
    fn a_blocked_migration_keeps_the_home_root_access_code() {
        let root = temp_dir("cfg-blocked-base");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let legacy = crate::paths::legacy_home_config(&home);
        let raw = r#"{"version":1,"config":{"port":18765,"accessCode":"424242","accessCodeEnabled":true}}"#;
        fs::write(&legacy, raw).unwrap();
        // A regular file where the base belongs: `Paths::resolve` cannot migrate.
        fs::write(crate::paths::home_base(&home), b"x").unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let paths = base_at(&data);

        let picked = resolve_effective_config_path(&paths, &home);
        assert_eq!(picked, data.join(crate::paths::CONFIG_FILE), "the seed lands in the base in effect");
        let startup = load_startup_config(&picked, &root.join("keep-awake.json"), &paths.backups(), false);

        assert!(!startup.invalid_mode);
        assert_eq!(startup.config.access_code, "424242", "the access code survives a failed migration");
        assert_eq!(fs::read(&picked).unwrap(), raw.as_bytes(), "the base holds the old bytes, not new ones");
        assert_eq!(fs::read(&legacy).unwrap(), raw.as_bytes(), "and the old file is left as it was");
        assert!(!home.join("backups").exists(), "nothing is derived beside the old document");
        fs::remove_dir_all(&root).ok();
    }

    /// A blocked migration must not put the reference copy of a broken document
    /// anywhere but the base: `<home>/backups` is not a directory this plugin owns.
    #[test]
    fn a_blocked_migration_leaves_no_derived_copy_outside_the_base() {
        let root = temp_dir("cfg-blocked-corrupt");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let legacy = crate::paths::legacy_home_config(&home);
        fs::write(&legacy, b"{ not json").unwrap();
        fs::write(crate::paths::home_base(&home), b"x").unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let paths = base_at(&data);

        let picked = resolve_effective_config_path(&paths, &home);
        let startup = load_startup_config(&picked, &root.join("keep-awake.json"), &paths.backups(), false);

        assert_eq!(picked, legacy);
        assert!(startup.invalid_mode, "an unparseable document still means safe mode");
        let copy = startup.corrupt_copy.expect("the reference copy is kept in the base");
        assert!(copy.starts_with(data.join("backups")), "and only there: {copy:?}");
        assert!(startup.warnings.iter().any(|w| w == "config-invalid"));
        assert!(!home.join("backups").exists(), "no derived directory appears beside the config");
        fs::remove_dir_all(&root).ok();
    }

    /// Same rule when the base exists and only its `backups/` is blocked: the
    /// copy is dropped rather than written next to the legacy config file.
    #[test]
    fn a_corrupt_copy_never_lands_beside_the_legacy_config_file() {
        let root = temp_dir("cfg-corrupt-in-base");
        let home = root.join("home");
        let base = crate::paths::home_base(&home);
        fs::create_dir_all(&base).unwrap();
        let legacy = crate::paths::legacy_home_config(&home);
        fs::write(&legacy, b"{ not json").unwrap();
        fs::write(crate::paths::backups_in(&base), b"x").unwrap();
        let paths = base_at(&base);

        let picked = resolve_effective_config_path(&paths, &home);
        let startup = load_startup_config(&picked, &root.join("keep-awake.json"), &paths.backups(), false);

        assert_eq!(picked, legacy, "the base holds no document, so the home file is the source");
        assert!(startup.invalid_mode);
        assert!(startup.corrupt_copy.is_none(), "a blocked backups directory means no copy at all");
        assert!(!home.join("backups").exists());
        fs::remove_dir_all(&root).ok();
    }

    /// The old document may sit in a directory this working copy does not own
    /// outright, so a link there is not a document to adopt.
    #[cfg(unix)]
    #[test]
    fn a_linked_old_document_is_not_adopted() {
        let root = temp_dir("cfg-legacy-link");
        let home = root.join("home");
        fs::create_dir_all(crate::paths::home_base(&home)).unwrap();
        let outside = root.join("outside.json");
        let raw = valid_doc(18765, 30);
        fs::write(&outside, &raw).unwrap();
        std::os::unix::fs::symlink(&outside, home.join("remote-control-config.json")).unwrap();

        let picked = resolve_effective_config_path(&base_at(&crate::paths::home_base(&home)), &home);

        assert_eq!(picked, crate::paths::home_config(&home));
        assert!(!picked.exists(), "nothing was minted from a link");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A junction or link at the base name hands every file inside it to
    /// whoever points it elsewhere, so a document reached through one is not a
    /// seed — even when the home itself is this user's own.
    #[cfg(unix)]
    #[test]
    fn a_linked_home_base_is_not_a_seed_source() {
        let root = temp_dir("cfg-linked-base");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let elsewhere = root.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("config.json"), valid_doc(18765, 30)).unwrap();
        std::os::unix::fs::symlink(&elsewhere, crate::paths::home_base(&home)).unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();

        let picked = resolve_effective_config_path(&base_at(&data), &home);

        assert_eq!(picked, data.join(crate::paths::CONFIG_FILE));
        assert!(!picked.exists(), "the linked document was not adopted");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A DSH_HOME that is a regular file makes every path inside it unusable:
    /// Windows answers `NotFound`, Unix answers ENOTDIR. Both must read as "no
    /// config here" so the kernel falls back instead of entering safe mode.
    #[test]
    fn a_component_that_is_a_regular_file_reads_as_missing_not_invalid() {
        let root = temp_dir("cfg-notdir");
        let home = root.join("home-is-a-file");
        fs::write(&home, b"not a directory").unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let home_config = crate::paths::home_config(&home);

        assert!(matches!(read_disk(&home_config).kind, DiskKind::Missing));
        let startup = load_startup_config(
            &home_config,
            &root.join("keep-awake.json"),
            &crate::paths::backups_in(&data),
            false,
        );
        assert!(!startup.invalid_mode, "an unusable location is not a corrupt document");
        assert!(startup.parse_error.is_none(), "{:?}", startup.parse_error);
        assert_eq!(
            resolve_effective_config_path(&base_at(&data), &home),
            data.join(crate::paths::CONFIG_FILE)
        );
        fs::remove_dir_all(&root).ok();
    }
