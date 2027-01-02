    use super::*;
    use crate::auth::status_value;
    use crate::test_support::{temp_dir, test_app};
    use serde_json::Map as JsonMap;

    fn body(value: Value) -> Vec<u8> {
        serde_json::to_vec(&value).unwrap()
    }

    fn base_config() -> Config {
        let mut cfg = Config::default().normalize();
        cfg.access_code = "123456".to_string();
        cfg
    }

    fn rev_of(app: &App) -> String {
        let (status, view) = get_config(app);
        assert_eq!(status, StatusCode::OK);
        view["revision"].as_str().unwrap().to_string()
    }

    fn disk(app: &App) -> Value {
        serde_json::from_slice(&std::fs::read(&app.config_path).unwrap()).unwrap()
    }

    fn write_disk(app: &App, value: &Value) -> String {
        let text = format!("{}\n", serde_json::to_string_pretty(value).unwrap());
        std::fs::write(&app.config_path, &text).unwrap();
        crate::config_store::revision_of(text.as_bytes())
    }

    fn err_code(value: &Value) -> &str {
        value["error"]["code"].as_str().unwrap_or("")
    }

    fn one_change(rev: &str, key: &str, value: Value) -> Vec<u8> {
        let mut changes = JsonMap::new();
        changes.insert(key.to_string(), value);
        body(json!({"baseRevision": rev, "changes": Value::Object(changes)}))
    }

    fn with_confirm(rev: &str, changes: Value, confirm: &[&str]) -> Vec<u8> {
        body(json!({"baseRevision": rev, "changes": changes, "confirm": confirm}))
    }

    #[test]
    fn get_config_is_sanitized_and_has_no_side_effects() {
        let dir = temp_dir("api-get");
        let app = test_app(&dir, base_config(), None);
        let bytes_before = std::fs::read(&app.config_path).unwrap();
        // An empty/expired pair token must NOT be rotated by GET /config.
        {
            let mut state = app.state.lock().unwrap();
            state.pair_token.clear();
            state.pair_expires_at = 0;
        }
        let (status, view) = get_config(&app);
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["ok"], true);
        assert_eq!(view["apiVersion"], 1);
        assert_eq!(view["state"], "in-sync");
        assert_eq!(view["pendingFields"], json!([]));
        let rev = view["revision"].as_str().unwrap();
        assert!(rev.starts_with("sha256:"));
        assert_eq!(rev.len(), 7 + 64);
        assert_eq!(view["activeRevision"], rev);
        assert_eq!(view["writable"], true);
        assert_eq!(view["exists"], true);
        assert_eq!(
            view["configPath"].as_str().unwrap(),
            app.config_path.to_string_lossy()
        );
        assert_eq!(view["values"]["lanAccess"], "auto");
        assert_eq!(view["values"]["port"], 18765);
        assert_eq!(view["values"]["accessCodeEnabled"], true);
        assert_eq!(view["values"]["pairTtlMinutes"], 30);
        assert_eq!(view["values"]["deviceMaxAgeDays"], 30);
        assert_eq!(view["values"]["publicBaseUrls"], json!([]));
        assert_eq!(view["values"]["publicLabels"], json!({}));
        assert_eq!(view["readOnly"]["bind"], json!(["auto"]));
        assert_eq!(view["readOnly"]["enabled"], true);
        assert_eq!(view["readOnly"]["allowPublicAccessCode"], false);
        assert_eq!(view["readOnly"]["upstream"], "http://127.0.0.1:5433");
        assert_eq!(view["readOnly"]["logLevel"], "info");
        assert_eq!(view["readOnly"]["keepAwake"], false);
        assert_eq!(view["accessCode"]["configured"], true);
        assert_eq!(view["accessCode"]["length"], 6);
        assert_eq!(view["accessCode"]["format"], "digits6");
        assert_eq!(view["upstreamSource"], "env");
        assert_eq!(view["parseError"], Value::Null);
        assert!(view["mtimeMs"].is_number());
        assert!(view["size"].as_u64().unwrap() > 0);
        assert!(!view.to_string().contains("123456"), "view must never echo the access code");
        {
            let state = app.state.lock().unwrap();
            assert!(state.pair_token.is_empty());
            assert_eq!(state.pair_expires_at, 0);
        }
        assert!(!app.state_path.exists(), "GET /config must not write the state file");
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes_before);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn post_config_live_fields_take_effect_immediately() {
        let dir = temp_dir("api-live");
        let app = test_app(&dir, base_config(), None);
        let old_rev = rev_of(&app);
        let (status, res) = post_config(
            &app,
            &body(json!({
                "baseRevision": old_rev,
                "changes": {
                    "pairTtlMinutes": 60,
                    "deviceMaxAgeDays": 45,
                    "publicBaseUrls": ["https://pub.example.test/path", "https://pub.example.test/other"],
                    "publicLabels": {"*.Pub.Example.Test": "Tunnel"}
                }
            })),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["ok"], true);
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["restartFields"], json!([]));
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(res["view"]["pendingFields"], json!([]));
        let live = res["liveApplied"].as_array().unwrap();
        for field in ["pairTtlMinutes", "deviceMaxAgeDays", "publicBaseUrls", "publicLabels"] {
            assert!(live.iter().any(|v| v == field), "liveApplied missing {field}: {live:?}");
        }
        let new_rev = res["view"]["revision"].as_str().unwrap().to_string();
        assert_ne!(new_rev, old_rev);
        assert_eq!(res["view"]["activeRevision"], new_rev);
        assert_eq!(res["config"], res["view"]);

        let snap = app.runtime_snapshot();
        assert_eq!(snap.config.pair_ttl_minutes, 60);
        assert_eq!(snap.config.device_max_age_days, 45);
        assert_eq!(snap.config.public_base_urls, vec!["https://pub.example.test".to_string()]);
        assert_eq!(
            snap.config.public_labels.get("pub.example.test").map(String::as_str),
            Some("Tunnel")
        );
        assert_eq!(snap.public_entries.len(), 1);
        assert!(snap.public_entries[0].label.contains("Tunnel"));
        assert_eq!(snap.active_revision, new_rev);
        assert_eq!(snap.active_raw_bytes.as_ref(), &std::fs::read(&app.config_path).unwrap());

        // Disk holds normalized values and never the env-derived upstream.
        let saved = disk(&app);
        assert_eq!(saved["config"]["pairTtlMinutes"], 60);
        assert_eq!(saved["config"]["publicBaseUrls"], json!(["https://pub.example.test"]));
        assert_eq!(saved["config"]["publicLabels"], json!({"pub.example.test": "Tunnel"}));
        assert_eq!(saved["config"]["upstream"], "");

        let status = status_value(&app);
        assert_eq!(status["addresses"].as_array().unwrap().len(), 1);
        assert_eq!(status["addresses"][0]["address"], "pub.example.test");
        assert!(status["addresses"][0]["label"].as_str().unwrap().contains("Tunnel"));
        assert_eq!(status["configState"]["state"], "in-sync");

        // Stale baseRevision → 409 with a fresh ConfigView; disk untouched.
        let bytes_before = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": old_rev, "changes": {"pairTtlMinutes": 30}})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-conflict");
        assert_eq!(res["error"]["details"]["revision"], new_rev);
        assert_eq!(res["error"]["details"]["state"], "in-sync");
        assert_eq!(res["error"]["details"]["pendingFields"], json!([]));
        assert_eq!(res["config"]["revision"], new_rev);
        assert_eq!(res["config"]["state"], "in-sync");
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes_before);

        // Saving the same value again is a byte-idempotent no-op.
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": new_rev, "changes": {"pairTtlMinutes": 60}})),
        );
        assert_eq!(status, StatusCode::OK);
        assert_eq!(res["changed"], false);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes_before);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn access_code_enabled_toggle_needs_confirm_and_generates_missing_code() {
        let dir = temp_dir("api-code-enabled");
        let app = test_app(&dir, base_config(), None);
        let rev = rev_of(&app);
        let bytes = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config(&app, &one_change(&rev, "accessCodeEnabled", json!(false)));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        assert_eq!(res["error"]["details"]["fields"], json!(["accessCodeEnabled"]));
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes);
        let (status, res) = post_config(
            &app,
            &with_confirm(&rev, json!({"accessCodeEnabled": false}), &["accessCodeEnabled"]),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["view"]["state"], "in-sync");
        assert!(!app.runtime_snapshot().config.access_code_enabled);
        let status = status_value(&app);
        assert_eq!(status["accessCode"], "");
        assert_eq!(status["accessCodeUsable"], false);

        // Enabling with an empty code generates one (never echoed in the response).
        let dir2 = temp_dir("api-code-gen");
        let mut cfg = Config::default().normalize();
        cfg.access_code_enabled = false;
        cfg.access_code.clear();
        let app2 = test_app(&dir2, cfg, None);
        let rev2 = rev_of(&app2);
        let (status, res) = post_config(&app2, &one_change(&rev2, "accessCodeEnabled", json!(true)));
        assert_eq!(status, StatusCode::OK, "{res}");
        let code = app2.runtime_snapshot().config.access_code.clone();
        assert!(is_digits6(&code), "generated code invalid: {code:?}");
        assert!(!res.to_string().contains(&code), "response must not echo the generated code");
        assert_eq!(res["view"]["accessCode"]["configured"], true);
        assert_eq!(res["view"]["accessCode"]["length"], 6);
        assert_eq!(disk(&app2)["config"]["accessCode"], code);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn port_and_lan_changes_require_confirm_and_restart_fields_do_not_swap() {
        let dir = temp_dir("api-restart");
        let app = test_app(&dir, base_config(), None);
        let rev = rev_of(&app);
        let bytes_before = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config(&app, &one_change(&rev, "port", json!(19000)));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        assert_eq!(res["error"]["details"]["fields"], json!(["port"]));
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes_before);
        assert_eq!(app.runtime_snapshot().config.port, 18765);

        let (status, res) = post_config(
            &app,
            &with_confirm(&rev, json!({"port": 19000}), &["port"]),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["port"]));
        assert_eq!(res["liveApplied"], json!([]));
        assert_eq!(res["view"]["state"], "external-change");
        let pending = res["view"]["pendingFields"].as_array().unwrap();
        assert!(pending.iter().any(|v| v == "port"));
        let disk_rev = res["view"]["revision"].as_str().unwrap().to_string();
        assert_ne!(disk_rev, res["view"]["activeRevision"]);
        assert_eq!(app.runtime_snapshot().config.port, 18765, "restart field must not swap early");
        assert_eq!(app.runtime_snapshot().active_revision, rev);
        assert_eq!(disk(&app)["config"]["port"], 19000);

        // Mixed live + restart: all-or-nothing, no partial live swap.
        let (status, res) = post_config(
            &app,
            &with_confirm(
                &disk_rev,
                json!({"port": 19001, "pairTtlMinutes": 55}),
                &["port"],
            ),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["port"]));
        assert_eq!(res["liveApplied"], json!([]));
        assert_eq!(app.runtime_snapshot().config.port, 18765);
        assert_eq!(
            app.runtime_snapshot().config.pair_ttl_minutes,
            30,
            "live field must wait for the restart too"
        );
        let pending: Vec<String> = res["view"]["pendingFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert!(pending.contains(&"port".to_string()));
        assert!(pending.contains(&"pairTtlMinutes".to_string()));
        let disk_rev = res["view"]["revision"].as_str().unwrap().to_string();

        // lanAccess maps to bind, needs confirm, and is restart-only.
        let (status, res) = post_config(&app, &one_change(&disk_rev, "lanAccess", json!("loopback")));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        // The pending external `port` would be applied by the same restart,
        // so its confirmation is required too.
        assert_eq!(res["error"]["details"]["fields"], json!(["lanAccess", "port"]));
        let (status, res) = post_config(
            &app,
            &with_confirm(&disk_rev, json!({"lanAccess": "loopback"}), &["lanAccess"]),
        );
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(res["error"]["details"]["fields"], json!(["port"]));
        let (status, res) = post_config(
            &app,
            &with_confirm(&disk_rev, json!({"lanAccess": "loopback"}), &["lanAccess", "port"]),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        let rf = res["restartFields"].as_array().unwrap();
        assert!(rf.iter().any(|v| v == "bind"));
        assert!(rf.iter().any(|v| v == "port"));
        assert_eq!(disk(&app)["config"]["bind"], json!(["127.0.0.1"]));
        assert_eq!(app.runtime_snapshot().config.bind, vec!["auto".to_string()]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lan_access_rejects_custom_bind_and_invalid_values() {
        let dir = temp_dir("api-lan");
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "config": {"bind": ["0.0.0.0"], "accessCode": "123456"}
        }))
        .unwrap();
        let mut cfg = base_config();
        cfg.bind = vec!["0.0.0.0".to_string()];
        let app = test_app(&dir, cfg, Some(&raw));
        let rev = rev_of(&app);
        let (_, view) = get_config(&app);
        assert_eq!(view["values"]["lanAccess"], "custom");
        assert_eq!(view["readOnly"]["bind"], json!(["0.0.0.0"]));
        let bytes = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config(&app, &one_change(&rev, "lanAccess", json!("auto")));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "validation-failed");
        assert_eq!(res["error"]["field"], "lanAccess");
        let (status, res) = post_config(&app, &one_change(&rev, "lanAccess", json!("custom")));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "validation-failed");
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes);
        assert_eq!(disk(&app)["config"]["bind"], json!(["0.0.0.0"]));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn post_config_whitelist_and_validation_errors() {
        let dir = temp_dir("api-validation");
        let app = test_app(&dir, base_config(), None);
        let rev = rev_of(&app);
        let bytes = std::fs::read(&app.config_path).unwrap();
        for (key, value) in [
            ("enabled", json!(false)),
            ("allowPublicAccessCode", json!(true)),
            ("bind", json!(["auto"])),
            ("tunnelScript", json!("C:\\x.ps1")),
            ("tunnelPwsh", json!("pwsh.exe")),
            ("tunnels", json!([])),
            ("upstream", json!("http://127.0.0.1:9")),
            ("logLevel", json!("debug")),
            ("keepAwake", json!(true)),
            ("accessCode", json!("654321")),
            ("futureField", json!(1)),
        ] {
            let (status, res) = post_config(&app, &one_change(&rev, key, value));
            assert_eq!(status, StatusCode::BAD_REQUEST, "{key}: {res}");
            assert_eq!(err_code(&res), "field-not-editable", "{key}");
            assert_eq!(res["error"]["field"], key);
        }
        let invalid_cases: Vec<(&str, Value, &str)> = vec![
            ("port", json!(0), "range"),
            ("port", json!(70000), "range"),
            ("port", json!("18765"), "type"),
            ("port", json!(18765.5), "type"),
            ("pairTtlMinutes", json!(0), "range"),
            ("pairTtlMinutes", json!(10081), "range"),
            ("pairTtlMinutes", json!("30"), "type"),
            ("deviceMaxAgeDays", json!(0), "range"),
            ("deviceMaxAgeDays", json!(3651), "range"),
            ("publicBaseUrls", json!(["ftp://x.test"]), "format"),
            ("publicBaseUrls", json!(["not a url"]), "format"),
            ("publicBaseUrls", json!(["https://ok.test", 5]), "type"),
            ("publicBaseUrls", json!([format!("https://{}.test", "a".repeat(2050))]), "too-long"),
            ("publicBaseUrls", json!(vec!["https://a.test"; 17]), "too-many"),
            ("publicLabels", json!({"": "x"}), "format"),
            ("publicLabels", json!({"ok.test": "  "}), "format"),
            ("publicLabels", json!({"bad host": "x"}), "format"),
            ("publicLabels", json!({"ok.test": "x".repeat(65)}), "too-long"),
            ("publicLabels", json!({"ok.test": 5}), "type"),
            ("accessCodeEnabled", json!("yes"), "type"),
            ("lanAccess", json!(1), "type"),
            ("lanAccess", json!("custom"), "not-allowed-value"),
        ];
        for (key, value, reason) in invalid_cases {
            let (status, res) = post_config(&app, &one_change(&rev, key, value));
            assert_eq!(status, StatusCode::BAD_REQUEST, "{key} {reason}: {res}");
            assert_eq!(err_code(&res), "validation-failed", "{key}");
            assert_eq!(res["error"]["field"], key, "{key}: {res}");
            assert_eq!(res["error"]["reason"], reason, "{key}: {res}");
        }
        let mut labels = JsonMap::new();
        for i in 0..33 {
            labels.insert(format!("h{i}.test"), json!("L"));
        }
        let (status, res) = post_config(&app, &one_change(&rev, "publicLabels", Value::Object(labels)));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(res["error"]["reason"], "too-many");
        // Structural errors.
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"port": 19000}, "extra": 1})),
        );
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_config(&app, &body(json!({"changes": {"port": 19000}})));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_config(&app, &body(json!({"baseRevision": rev, "changes": {}})));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"port": 19000}, "confirm": "port"})),
        );
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_config(&app, b"[1,2]");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_config(&app, b"{not json");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-json");
        assert_eq!(
            std::fs::read(&app.config_path).unwrap(),
            bytes,
            "no rejected request may modify the file"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn post_config_conflict_invalid_and_missing_rebuild() {
        let dir = temp_dir("api-states");
        let cfg = base_config();
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "config": {"port": 18765, "accessCode": "123456", "customNote": "keep"}
        }))
        .unwrap();
        let app = test_app(&dir, cfg, Some(&raw));
        let rev = rev_of(&app);
        assert_eq!(get_config(&app).1["state"], "in-sync");

        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": "sha256:deadbeef", "changes": {"pairTtlMinutes": 60}})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-conflict");
        assert_eq!(res["config"]["revision"], rev);
        assert_eq!(res["config"]["state"], "in-sync");

        // Missing disk → state missing, revision sentinel; old revision conflicts.
        std::fs::remove_file(&app.config_path).unwrap();
        let (status, view) = get_config(&app);
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["state"], "missing");
        assert_eq!(view["revision"], "missing");
        assert_eq!(view["activeRevision"], rev);
        assert_eq!(view["exists"], false);
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 60}})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-conflict");
        assert_eq!(res["error"]["details"]["revision"], "missing");
        assert_eq!(res["error"]["details"]["state"], "missing");
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": "missing"})));
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-missing");
        // POST /config with baseRevision:"missing" rebuilds from active_raw_bytes.
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": "missing", "changes": {"pairTtlMinutes": 77}})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 77);
        assert!(app.config_path.exists());
        let saved = disk(&app);
        assert_eq!(saved["config"]["pairTtlMinutes"], 77);
        assert_eq!(saved["config"]["customNote"], "keep", "unknown keys survive rebuild");
        assert!(
            crate::config_store::list_backups(&app.paths.backups()).is_empty(),
            "no backup for a rebuilt missing file"
        );

        // Invalid disk → state invalid with parseError; writes 422 and leave it alone.
        let corrupt = "{\n  \"config\": {\n    \"port\": 18765,\n  }\n}\n";
        std::fs::write(&app.config_path, corrupt).unwrap();
        let (status, view) = get_config(&app);
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["state"], "invalid");
        assert_eq!(view["pendingFields"], json!([]));
        let line = view["parseError"]["line"].as_u64().unwrap();
        assert!(line >= 3, "parseError line = {line}");
        assert!(view["parseError"]["column"].as_u64().unwrap() >= 1);
        assert!(!view["parseError"]["message"].as_str().unwrap().is_empty());
        assert!(!view["parseError"].to_string().contains("18765"));
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": "anything", "changes": {"pairTtlMinutes": 60}})),
        );
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(err_code(&res), "config-invalid");
        assert_eq!(res["error"]["details"]["line"], line);
        assert!(res["error"]["details"]["parseError"]["message"].is_string());
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": "anything"})));
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(err_code(&res), "config-invalid");
        let (status, res) =
            post_access_code(&app, &body(json!({"baseRevision": "anything", "action": "regenerate"})));
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(err_code(&res), "config-invalid");
        assert_eq!(std::fs::read_to_string(&app.config_path).unwrap(), corrupt);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn access_code_endpoints_update_live_and_never_echo() {
        let dir = temp_dir("api-access-code");
        let app = test_app(&dir, base_config(), None);
        let rev = rev_of(&app);
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": rev, "action": "set", "value": "654321"})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["liveApplied"], json!(["accessCode"]));
        assert!(!res.to_string().contains("654321"), "access code must never be echoed");
        assert!(!res.to_string().contains("123456"), "old code must never be echoed");
        assert_eq!(res["accessCode"]["configured"], true);
        assert_eq!(res["accessCode"]["length"], 6);
        assert_eq!(res["accessCode"]["format"], "digits6");
        assert_eq!(app.runtime_snapshot().config.access_code, "654321");
        assert_eq!(disk(&app)["config"]["accessCode"], "654321");
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(res["view"]["revision"], res["view"]["activeRevision"]);
        assert_eq!(status_value(&app)["accessCode"], "654321");

        // Same value: no-op.
        let rev2 = rev_of(&app);
        let bytes = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": rev2, "action": "set", "value": "654321"})),
        );
        assert_eq!(status, StatusCode::OK);
        assert_eq!(res["changed"], false);
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes);

        // Regenerate: different 6 digits, live, never echoed.
        let (status, res) =
            post_access_code(&app, &body(json!({"baseRevision": rev2, "action": "regenerate"})));
        assert_eq!(status, StatusCode::OK, "{res}");
        let code = app.runtime_snapshot().config.access_code.clone();
        assert!(is_digits6(&code));
        assert_ne!(code, "654321");
        assert!(!res.to_string().contains(&code));
        assert_eq!(disk(&app)["config"]["accessCode"], code);

        // Invalid input is rejected without touching disk or echoing the value.
        let rev3 = rev_of(&app);
        let bytes = std::fs::read(&app.config_path).unwrap();
        for payload in [
            json!({"baseRevision": rev3, "action": "set", "value": "12345"}),
            json!({"baseRevision": rev3, "action": "set", "value": "12345a"}),
            json!({"baseRevision": rev3, "action": "set", "value": "１２３４５６"}),
            json!({"baseRevision": rev3, "action": "set"}),
            json!({"baseRevision": rev3, "action": "set", "value": 123456}),
        ] {
            let (status, res) = post_access_code(&app, &body(payload.clone()));
            assert_eq!(status, StatusCode::BAD_REQUEST, "{payload}: {res}");
            assert_eq!(err_code(&res), "access-code-invalid");
        }
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes);
        let (status, res) =
            post_access_code(&app, &body(json!({"baseRevision": rev3, "action": "bogus"})));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": rev3, "action": "regenerate", "extra": true})),
        );
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "bad-request");
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": "sha256:stale", "action": "regenerate"})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-conflict");
        assert_eq!(res["config"]["revision"], rev3);

        // With a pending restart field on disk, /access-code writes the merged
        // document only after the pending impact field is confirmed, and does
        // not swap the snapshot early.
        let mut saved = disk(&app);
        saved["config"]["port"] = json!(19000);
        write_disk(&app, &saved);
        let rev4 = rev_of(&app);
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": rev4, "action": "set", "value": "111111"})),
        );
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        assert_eq!(res["error"]["details"]["fields"], json!(["port"]));
        let (status, res) = post_access_code(
            &app,
            &body(json!({
                "baseRevision": rev4, "action": "set", "value": "111111", "confirm": ["port"]
            })),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["port"]));
        assert_eq!(res["liveApplied"], json!([]));
        assert_eq!(
            app.runtime_snapshot().config.access_code,
            code,
            "old snapshot kept until restart"
        );
        assert_eq!(app.runtime_snapshot().config.port, 18765);
        let saved = disk(&app);
        assert_eq!(saved["config"]["accessCode"], "111111");
        assert_eq!(saved["config"]["port"], 19000);
        assert!(!res.to_string().contains("111111"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apply_routes_live_and_restart_differences_all_or_nothing() {
        let dir = temp_dir("api-apply");
        let app = test_app(&dir, base_config(), None);
        let orig_rev = rev_of(&app);
        let mut saved = disk(&app);
        saved["config"]["pairTtlMinutes"] = json!(55);
        saved["config"]["publicBaseUrls"] = json!(["https://new.example.test"]);
        saved["config"]["publicLabels"] = json!({"new.example.test": "New"});
        saved["config"]["customNote"] = json!("keep me");
        let edited_rev = write_disk(&app, &saved);
        assert_ne!(edited_rev, orig_rev);

        let (_, view) = get_config(&app);
        assert_eq!(view["state"], "external-change");
        assert_eq!(
            view["pendingFields"],
            json!(["pairTtlMinutes", "publicBaseUrls", "publicLabels"])
        );
        assert_eq!(view["revision"], edited_rev);
        assert_eq!(view["activeRevision"], orig_rev);

        // Stale baseRevision → 409 with fresh view.
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": orig_rev})));
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-conflict");
        assert_eq!(res["config"]["revision"], edited_rev);
        assert_eq!(res["config"]["state"], "external-change");

        // Live-only apply: swaps immediately, no restart, no confirm needed.
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": edited_rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["restartFields"], json!([]));
        for field in ["pairTtlMinutes", "publicBaseUrls", "publicLabels"] {
            assert!(
                res["liveApplied"].as_array().unwrap().iter().any(|v| v == field),
                "liveApplied missing {field}: {res}"
            );
        }
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(res["view"]["pendingFields"], json!([]));
        let applied_rev = res["view"]["revision"].as_str().unwrap().to_string();
        assert_eq!(res["view"]["activeRevision"], applied_rev);
        let snap = app.runtime_snapshot();
        assert_eq!(snap.config.pair_ttl_minutes, 55);
        assert_eq!(snap.public_entries.len(), 1);
        assert_eq!(snap.public_entries[0].base, "https://new.example.test");
        assert_eq!(snap.active_revision, applied_rev);

        // Applying with no differences is a no-op.
        let bytes = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": applied_rev})));
        assert_eq!(status, StatusCode::OK);
        assert_eq!(res["changed"], false);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(std::fs::read(&app.config_path).unwrap(), bytes);

        // Mixed live + restart edit: confirm required; with confirm, no partial swap.
        let mut saved = disk(&app);
        saved["config"]["port"] = json!(19000);
        saved["config"]["pairTtlMinutes"] = json!(66);
        let rev = write_disk(&app, &saved);
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        assert_eq!(res["error"]["details"]["fields"], json!(["port"]));
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 55);
        assert_eq!(app.runtime_snapshot().config.port, 18765);
        let (status, res) = post_config_apply(
            &app,
            &body(json!({"baseRevision": rev, "confirm": ["port"]})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["port"]));
        assert_eq!(res["liveApplied"], json!([]));
        let snap = app.runtime_snapshot();
        assert_eq!(snap.config.port, 18765);
        assert_eq!(
            snap.config.pair_ttl_minutes, 55,
            "no live field may swap when a restart field differs"
        );
        assert_eq!(snap.active_revision, applied_rev);
        let pending = res["view"]["pendingFields"].as_array().unwrap();
        assert!(pending.iter().any(|v| v == "port"));
        assert!(pending.iter().any(|v| v == "pairTtlMinutes"));
        assert_eq!(res["view"]["state"], "external-change");

        // enabled / bind / allowPublicAccessCode→true / accessCodeEnabled→false /
        // deviceMaxAgeDays smaller all need confirmation on apply.
        let mut saved = disk(&app);
        saved["config"]["enabled"] = json!(false);
        saved["config"]["bind"] = json!(["127.0.0.1"]);
        saved["config"]["allowPublicAccessCode"] = json!(true);
        saved["config"]["accessCodeEnabled"] = json!(false);
        saved["config"]["deviceMaxAgeDays"] = json!(10);
        saved["config"]["publicBaseUrls"] = json!([]);
        saved["config"]["pairTtlMinutes"] = json!(30);
        saved["config"]["port"] = json!(18765);
        let rev = write_disk(&app, &saved);
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err_code(&res), "confirmation-required");
        let fields: Vec<String> = res["error"]["details"]["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        for field in ["bind", "enabled", "allowPublicAccessCode", "accessCodeEnabled", "deviceMaxAgeDays"] {
            assert!(
                fields.contains(&field.to_string()),
                "missing confirm field {field}: {fields:?}"
            );
        }
        let (status, res) = post_config_apply(
            &app,
            &body(json!({
                "baseRevision": rev,
                "confirm": ["bind", "enabled", "allowPublicAccessCode", "accessCodeEnabled", "deviceMaxAgeDays"]
            })),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], true);
        let rf = res["restartFields"].as_array().unwrap();
        assert!(rf.iter().any(|v| v == "bind"));
        assert!(rf.iter().any(|v| v == "enabled"));

        // Invalid locked field (upstream) → 422, no restart, disk untouched.
        let mut saved = disk(&app);
        saved["config"]["upstream"] = json!("https://bad.example");
        saved["config"]["pairTtlMinutes"] = json!(90);
        let rev = write_disk(&app, &saved);
        let before = std::fs::read(&app.config_path).unwrap();
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(err_code(&res), "config-invalid");
        assert_eq!(res["error"]["details"]["field"], "upstream");
        assert_eq!(res["error"]["field"], "upstream");
        assert!(res["error"]["details"]["parseError"]["message"]
            .as_str()
            .unwrap()
            .contains("upstream"));
        assert_eq!(std::fs::read(&app.config_path).unwrap(), before);
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 55);

        // Flat legacy doc: apply migrates once (with backup) and swaps live diffs.
        let dir2 = temp_dir("api-apply-flat");
        let app2 = test_app(&dir2, base_config(), None);
        let flat = format!(
            "{}\n",
            serde_json::to_string(&json!({
                "version": 1, "port": 18765, "accessCode": "123456",
                "bind": ["auto"], "pairTtlMinutes": 42, "customFlat": true
            }))
            .unwrap()
        );
        std::fs::write(&app2.config_path, &flat).unwrap();
        let flat_rev = crate::config_store::revision_of(flat.as_bytes());
        let (_, view) = get_config(&app2);
        assert_eq!(view["state"], "external-change");
        assert_eq!(view["pendingFields"], json!(["pairTtlMinutes"]));
        let (status, res) = post_config_apply(&app2, &body(json!({"baseRevision": flat_rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["liveApplied"], json!(["pairTtlMinutes"]));
        assert_eq!(res["view"]["state"], "in-sync");
        let migrated = disk(&app2);
        assert!(migrated.get("config").is_some());
        assert!(migrated.get("port").is_none());
        assert_eq!(migrated["config"]["customFlat"], true);
        assert_eq!(migrated["config"]["pairTtlMinutes"], 42);
        assert_eq!(app2.runtime_snapshot().config.pair_ttl_minutes, 42);
        let backups = crate::config_store::list_backups(&app2.paths.backups());
        assert!(!backups.is_empty());
        assert_eq!(std::fs::read(backups.last().unwrap()).unwrap(), flat.as_bytes());
        assert_eq!(res["view"]["revision"], res["view"]["activeRevision"]);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn keep_awake_transaction_keeps_pending_fields_and_rolls_back_on_invalid_config() {
        let dir = temp_dir("api-keepawake");
        let app = test_app(&dir, base_config(), None);
        let initial_rev = rev_of(&app);
        let mut saved = disk(&app);
        saved["config"]["port"] = json!(19000);
        let edited_rev = write_disk(&app, &saved);
        let (_, view) = get_config(&app);
        assert_eq!(view["pendingFields"], json!(["port"]));
        assert_eq!(view["revision"], edited_rev);

        app.set_keep_awake(true).unwrap();
        let snap = app.runtime_snapshot();
        assert!(snap.config.keep_awake);
        assert_eq!(snap.config.port, 18765, "keepAwake write must not apply pending restart fields");
        assert_eq!(snap.config.pair_ttl_minutes, 30);
        let saved_after = disk(&app);
        assert_eq!(saved_after["config"]["keepAwake"], true);
        assert_eq!(saved_after["config"]["port"], 19000, "pending external edit is preserved on disk");
        let (_, view) = get_config(&app);
        assert_eq!(view["state"], "external-change");
        assert_eq!(view["pendingFields"], json!(["port"]));
        assert_eq!(
            view["activeRevision"],
            initial_rev,
            "keepAwake write must not advance activeRevision while other disk fields are pending"
        );
        assert_eq!(
            view["revision"],
            crate::config_store::revision_of(&std::fs::read(&app.config_path).unwrap())
        );
        assert_ne!(view["revision"], view["activeRevision"]);
        let status = status_value(&app);
        assert_eq!(status["keepAwake"]["enabled"], true);
        assert_eq!(status["keepAwake"]["active"], true);
        assert_eq!(status["configState"]["pendingFields"], json!(["port"]));

        app.set_keep_awake(false).unwrap();
        assert!(!app.runtime_snapshot().config.keep_awake);
        assert_eq!(disk(&app)["config"]["keepAwake"], false);
        assert_eq!(status_value(&app)["keepAwake"]["active"], false);
        let (_, view) = get_config(&app);
        assert_eq!(view["state"], "external-change");
        assert_eq!(view["pendingFields"], json!(["port"]));
        assert_eq!(view["activeRevision"], initial_rev);

        // Corrupt config: toggle refuses, rolls back the lease, writes no override.
        std::fs::write(&app.config_path, "{broken").unwrap();
        assert_eq!(
            app.set_keep_awake(true),
            Err(crate::power::PowerError::InvalidConfig)
        );
        assert!(!app.runtime_snapshot().config.keep_awake);
        assert_eq!(status_value(&app)["keepAwake"]["enabled"], false);
        assert!(!app.override_path.exists());
        assert_eq!(std::fs::read_to_string(&app.config_path).unwrap(), "{broken");
        std::fs::remove_dir_all(&dir).ok();

        // Without other pending fields, keepAwake advances activeRevision and
        // leaves the view in-sync.
        let dir2 = temp_dir("api-keepawake-clean");
        let app2 = test_app(&dir2, base_config(), None);
        let _ = rev_of(&app2);
        app2.set_keep_awake(true).unwrap();
        let (_, view) = get_config(&app2);
        assert_eq!(view["state"], "in-sync");
        assert_eq!(view["pendingFields"], json!([]));
        assert_eq!(
            view["activeRevision"],
            crate::config_store::revision_of(&std::fs::read(&app2.config_path).unwrap())
        );
        assert_eq!(view["revision"], view["activeRevision"]);
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn concurrent_config_writes_and_keep_awake_preserve_both() {
        use std::sync::atomic::AtomicUsize;
        let dir = temp_dir("api-concurrent");
        let app = test_app(&dir, base_config(), None);
        let successes = AtomicUsize::new(0);
        let keepawake_errors = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let a = app.clone();
            let ok_count = &successes;
            scope.spawn(move || {
                let mut i = 0usize;
                let mut attempts = 0;
                while i < 20 && attempts < 400 {
                    attempts += 1;
                    let rev = match get_config(&a).1["revision"].as_str() {
                        Some(r) => r.to_string(),
                        None => continue,
                    };
                    let target = 40 + i as u32;
                    let (status, _) = post_config(
                        &a,
                        &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": target}})),
                    );
                    if status == StatusCode::OK {
                        ok_count.fetch_add(1, Ordering::SeqCst);
                        i += 1;
                    } else {
                        assert_eq!(status, StatusCode::CONFLICT, "unexpected status under contention");
                    }
                }
                assert_eq!(i, 20, "config writer did not finish");
            });
            let b = app.clone();
            let ka_err = &keepawake_errors;
            scope.spawn(move || {
                for i in 0..20usize {
                    if b.set_keep_awake(i % 2 == 0).is_err() {
                        ka_err.fetch_add(1, Ordering::SeqCst);
                    }
                }
            });
        });
        assert_eq!(keepawake_errors.load(Ordering::SeqCst), 0);
        assert_eq!(successes.load(Ordering::SeqCst), 20);
        let saved = disk(&app);
        assert_eq!(saved["config"]["pairTtlMinutes"], 59);
        assert_eq!(saved["config"]["keepAwake"], false);
        let snap = app.runtime_snapshot();
        assert_eq!(snap.config.pair_ttl_minutes, 59);
        assert!(!snap.config.keep_awake);
        let view = get_config(&app).1;
        assert_eq!(view["state"], "in-sync", "final disk state matches the snapshot: {view}");
        std::fs::remove_dir_all(&dir).ok();
    }

    // Windows-specific: this simulates an unwritable config location with a
    // path below a regular file. On Unix that path yields ENOTDIR, which the
    // store reports as an invalid document (400) instead of the read-only
    // conflict (409) exercised here.
    #[cfg(windows)]
    #[test]
    fn read_only_directory_blocks_writes_via_real_probe() {
        let dir = temp_dir("api-readonly");
        let app = test_app(&dir, base_config(), None);
        let blocker = dir.join("blocker-file");
        std::fs::write(&blocker, b"x").unwrap();
        let blocked_path = blocker.join(crate::paths::CONFIG_FILE);
        let mut app = app;
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.config_path = blocked_path.clone();
            m.writable.store(false, Ordering::SeqCst);
        }
        let (_, view) = get_config(&app);
        assert_eq!(view["writable"], false);
        assert_eq!(view["state"], "missing");
        let rev = view["revision"].as_str().unwrap().to_string();
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 60}})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-readonly");
        assert_eq!(res["config"]["writable"], false);
        assert!(!blocked_path.exists());
        let (status, res) = post_access_code(
            &app,
            &body(json!({"baseRevision": rev, "action": "regenerate"})),
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err_code(&res), "config-readonly");
        assert!(!blocked_path.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn writable_cache_false_recovers_after_reprobe() {
        let dir = temp_dir("api-reprobe");
        let app = test_app(&dir, base_config(), None);
        app.writable.store(false, Ordering::SeqCst);
        let rev = rev_of(&app);
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 50}})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert!(app.writable.load(Ordering::SeqCst), "probe must refresh the cache");
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 50);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apply_keep_awake_edit_reconciles_the_power_lease() {
        let dir = temp_dir("api-apply-ka");
        let app = test_app(&dir, base_config(), None);
        let rev = rev_of(&app);
        let mut saved = disk(&app);
        saved["config"]["keepAwake"] = json!(true);
        let edited_rev = write_disk(&app, &saved);
        let (_, view) = get_config(&app);
        assert_eq!(view["state"], "external-change");
        assert_eq!(view["pendingFields"], json!(["keepAwake"]));
        assert_eq!(status_value(&app)["keepAwake"]["enabled"], false);
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": edited_rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["liveApplied"], json!(["keepAwake"]));
        assert_eq!(res["view"]["state"], "in-sync");
        assert_ne!(res["view"]["revision"], rev);
        assert_eq!(res["view"]["revision"], res["view"]["activeRevision"]);
        let status = status_value(&app);
        assert_eq!(status["keepAwake"]["enabled"], true);
        assert_eq!(status["keepAwake"]["active"], true);
        assert!(app.runtime_snapshot().config.keep_awake);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn safe_mode_recovery_requests_a_kernel_restart() {
        let dir = temp_dir("api-safe-recover");
        let mut app = test_app(&dir, base_config(), None);
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.invalid_mode = true;
            m.running = false;
            m.bound_port = 0;
        }
        let rev = rev_of(&app);
        let (_, view) = get_config(&app);
        assert_eq!(view["safeMode"], true);
        assert_eq!(view["restartRequired"], true);
        assert_eq!(view["restartFields"], json!(["enabled"]));
        let status = status_value(&app);
        assert_eq!(status["configState"]["safeMode"], true);
        // A write that would normally be live still asks for a restart so the
        // restarted kernel leaves admin-only safe mode.
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 40}})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["enabled"]));
        assert_eq!(res["liveApplied"], json!([]));
        assert_eq!(res["view"]["safeMode"], true);
        assert_eq!(res["view"]["restartRequired"], true);
        assert_eq!(res["view"]["restartFields"], json!(["enabled"]));
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 30, "safe mode never swaps early");

        // Apply with no semantic differences also requests the restart.
        let dir2 = temp_dir("api-safe-recover-apply");
        let mut app2 = test_app(&dir2, base_config(), None);
        {
            let m = Arc::get_mut(&mut app2).unwrap();
            m.invalid_mode = true;
            m.running = false;
            m.bound_port = 0;
        }
        let rev2 = rev_of(&app2);
        let (status, res) = post_config_apply(&app2, &body(json!({"baseRevision": rev2})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], false);
        assert_eq!(res["restartRequired"], true);
        assert_eq!(res["restartFields"], json!(["enabled"]));
        assert_eq!(res["view"]["safeMode"], true);
        assert_eq!(res["view"]["restartRequired"], true);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn semantic_validation_blocks_bad_upstream_and_bind_on_all_write_paths() {
        let dir = temp_dir("api-upstream-invalid");
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "config": {
                "port": 18765, "bind": ["auto"], "accessCodeEnabled": true,
                "accessCode": "123456", "upstream": "https://bad.example"
            }
        }))
        .unwrap();
        let app = test_app(&dir, base_config(), Some(&raw));
        let before = std::fs::read(&app.config_path).unwrap();
        let rev = rev_of(&app);
        let (status, res) = post_config(
            &app,
            &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 50}})),
        );
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{res}");
        assert_eq!(err_code(&res), "config-invalid");
        assert_eq!(res["error"]["field"], "upstream");
        assert_eq!(res["error"]["details"]["field"], "upstream");
        assert!(res["error"]["details"]["parseError"]["message"]
            .as_str()
            .unwrap()
            .contains("upstream"));
        assert_eq!(std::fs::read(&app.config_path).unwrap(), before);
        assert!(crate::config_store::list_backups(&app.paths.backups()).is_empty());

        let (status, res) = post_access_code(&app, &body(json!({"baseRevision": rev, "action": "regenerate"})));
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{res}");
        assert_eq!(res["error"]["details"]["field"], "upstream");
        assert_eq!(std::fs::read(&app.config_path).unwrap(), before);

        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{res}");
        assert_eq!(res["error"]["details"]["field"], "upstream");
        assert_eq!(std::fs::read(&app.config_path).unwrap(), before);
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 30);

        assert_eq!(app.set_keep_awake(true), Err(crate::power::PowerError::InvalidConfig));
        assert!(!app.runtime_snapshot().config.keep_awake);
        assert!(!app.override_path.exists());
        assert_eq!(std::fs::read(&app.config_path).unwrap(), before);
        assert!(crate::config_store::list_backups(&app.paths.backups()).is_empty());

        // Invalid bind on disk is rejected by the same shared validation.
        let dir2 = temp_dir("api-bind-invalid");
        let raw2 = serde_json::to_vec(&json!({
            "version": 1,
            "config": {"port": 18765, "bind": ["bad.host"], "accessCode": "123456"}
        }))
        .unwrap();
        let app2 = test_app(&dir2, base_config(), Some(&raw2));
        let rev2 = rev_of(&app2);
        let (status, res) = post_config(
            &app2,
            &body(json!({"baseRevision": rev2, "changes": {"pairTtlMinutes": 50}})),
        );
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{res}");
        assert_eq!(res["error"]["details"]["field"], "bind");
        assert_eq!(std::fs::read(&app2.config_path).unwrap(), raw2);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn post_config_confirm_covers_all_pending_impact_fields() {
        type Mutator = Box<dyn Fn(&mut Value)>;
        let cases: Vec<(&str, Mutator, Vec<&str>, bool)> = vec![
            (
                "pending-port",
                Box::new(|doc| doc["config"]["port"] = json!(19002)),
                vec!["port"],
                true,
            ),
            (
                "pending-allow-public",
                Box::new(|doc| doc["config"]["allowPublicAccessCode"] = json!(true)),
                vec!["allowPublicAccessCode"],
                false,
            ),
            (
                "pending-code-enabled",
                Box::new(|doc| doc["config"]["accessCodeEnabled"] = json!(false)),
                vec!["accessCodeEnabled"],
                false,
            ),
            (
                "pending-max-age",
                Box::new(|doc| doc["config"]["deviceMaxAgeDays"] = json!(10)),
                vec!["deviceMaxAgeDays"],
                false,
            ),
            (
                "pending-enabled",
                Box::new(|doc| doc["config"]["enabled"] = json!(false)),
                vec!["enabled"],
                true,
            ),
            (
                "pending-bind",
                Box::new(|doc| doc["config"]["bind"] = json!(["127.0.0.1"])),
                vec!["bind"],
                true,
            ),
        ];
        for (tag, mutate, fields, restart) in cases {
            let dir = temp_dir(tag);
            let app = test_app(&dir, base_config(), None);
            let mut saved = disk(&app);
            mutate(&mut saved);
            let rev = write_disk(&app, &saved);
            let before = std::fs::read(&app.config_path).unwrap();
            let (status, res) = post_config(
                &app,
                &body(json!({"baseRevision": rev, "changes": {"pairTtlMinutes": 50}})),
            );
            assert_eq!(status, StatusCode::BAD_REQUEST, "{tag}: {res}");
            assert_eq!(err_code(&res), "confirmation-required", "{tag}");
            let got: Vec<String> = res["error"]["details"]["fields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            assert_eq!(got, fields, "{tag}");
            assert_eq!(
                std::fs::read(&app.config_path).unwrap(),
                before,
                "{tag}: unconfirmed save must not write"
            );
            assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 30, "{tag}");

            let confirm: Vec<&str> = fields.clone();
            let (status, res) = post_config(
                &app,
                &body(json!({
                    "baseRevision": rev,
                    "changes": {"pairTtlMinutes": 50},
                    "confirm": confirm
                })),
            );
            assert_eq!(status, StatusCode::OK, "{tag}: {res}");
            assert_eq!(res["restartRequired"], restart, "{tag}");
            let saved = disk(&app);
            assert_eq!(saved["config"]["pairTtlMinutes"], 50, "{tag}");
            if restart {
                assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 30, "{tag}: no early swap");
            } else {
                assert_eq!(res["view"]["state"], "in-sync", "{tag}");
                assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 50, "{tag}");
            }
            std::fs::remove_dir_all(&dir).ok();
        }

        // Reverting a pending port back to the running value has no impact and
        // therefore needs no confirmation.
        let dir = temp_dir("pending-port-revert");
        let app = test_app(&dir, base_config(), None);
        let mut saved = disk(&app);
        saved["config"]["port"] = json!(19002);
        let rev = write_disk(&app, &saved);
        let (status, res) = post_config(
            &app,
            &body(json!({
                "baseRevision": rev,
                "changes": {"port": 18765, "pairTtlMinutes": 50}
            })),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(disk(&app)["config"]["port"], 18765);
        assert_eq!(app.runtime_snapshot().config.port, 18765);
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 50);
        assert_eq!(res["view"]["state"], "in-sync");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn readonly_empty_access_code_is_unusable_and_apply_keeps_it_empty() {
        let dir = temp_dir("api-ro-empty-code");
        let mut cfg = base_config();
        cfg.access_code.clear();
        let app = test_app(&dir, cfg, None);
        app.writable.store(false, Ordering::SeqCst);
        let (_, view) = get_config(&app);
        assert_eq!(view["state"], "in-sync");
        assert_eq!(view["pendingFields"], json!([]));
        assert_eq!(view["accessCode"]["configured"], false);
        assert_eq!(view["values"]["accessCodeEnabled"], true);
        let rev = view["revision"].as_str().unwrap().to_string();
        let status = status_value(&app);
        assert_eq!(status["accessCode"], "");
        assert_eq!(status["accessCodeUsable"], false);
        let issues = status["issues"].as_array().unwrap();
        assert!(
            issues
                .iter()
                .any(|i| i["code"] == "access-code-unavailable" && i["params"]["reason"] == "read-only"),
            "{issues:?}"
        );
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], false);
        assert_eq!(app.runtime_snapshot().config.access_code, "");
        assert_eq!(disk(&app)["config"]["accessCode"], "");

        // Live-only external edits still apply in memory on a read-only home.
        let mut saved = disk(&app);
        saved["config"]["pairTtlMinutes"] = json!(42);
        let edited_rev = write_disk(&app, &saved);
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": edited_rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["liveApplied"], json!(["pairTtlMinutes"]));
        assert_eq!(app.runtime_snapshot().config.access_code, "");
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 42);
        assert_eq!(res["view"]["accessCode"]["configured"], false);
        assert_eq!(res["view"]["state"], "in-sync");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apply_generates_missing_access_code_only_when_enabled_and_writable() {
        let dir = temp_dir("api-apply-code");
        let app = test_app(&dir, base_config(), None);
        let mut saved = disk(&app);
        saved["config"]["accessCode"] = json!("");
        let rev = write_disk(&app, &saved);
        let (_, view) = get_config(&app);
        assert!(view["pendingFields"].as_array().unwrap().iter().any(|v| v == "accessCode"));
        let backups_before = crate::config_store::list_backups(&app.paths.backups()).len();
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert!(res["liveApplied"].as_array().unwrap().iter().any(|v| v == "accessCode"));
        let saved = disk(&app);
        let code = saved["config"]["accessCode"].as_str().unwrap().to_string();
        assert!(is_digits6(&code), "generated code: {code:?}");
        assert_eq!(app.runtime_snapshot().config.access_code, code);
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(res["view"]["accessCode"]["configured"], true);
        assert_eq!(res["view"]["revision"], res["view"]["activeRevision"]);
        assert!(!res.to_string().contains(&code), "response must not echo the generated code");
        assert_eq!(status_value(&app)["accessCode"], code);
        assert!(crate::config_store::list_backups(&app.paths.backups()).len() > backups_before);

        // Disabled code login with an empty code generates nothing.
        let dir2 = temp_dir("api-apply-code-off");
        let app2 = test_app(&dir2, base_config(), None);
        let mut saved = disk(&app2);
        saved["config"]["accessCodeEnabled"] = json!(false);
        saved["config"]["accessCode"] = json!("");
        let rev2 = write_disk(&app2, &saved);
        let (status, res) = post_config_apply(
            &app2,
            &body(json!({"baseRevision": rev2, "confirm": ["accessCodeEnabled"]})),
        );
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["restartRequired"], false);
        assert_eq!(disk(&app2)["config"]["accessCode"], "");
        assert_eq!(app2.runtime_snapshot().config.access_code, "");
        assert!(!app2.runtime_snapshot().config.access_code_enabled);
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn apply_on_readonly_home_skips_migration_and_applies_live_in_memory() {
        let dir = temp_dir("api-ro-flat");
        let app = test_app(&dir, base_config(), None);
        app.writable.store(false, Ordering::SeqCst);
        let flat = format!(
            "{}\n",
            serde_json::to_string(&json!({
                "version": 1, "port": 18765, "accessCode": "123456",
                "bind": ["auto"], "pairTtlMinutes": 42
            }))
            .unwrap()
        );
        std::fs::write(&app.config_path, &flat).unwrap();
        let rev = crate::config_store::revision_of(flat.as_bytes());
        let (status, res) = post_config_apply(&app, &body(json!({"baseRevision": rev})));
        assert_eq!(status, StatusCode::OK, "{res}");
        assert_eq!(res["changed"], true);
        assert_eq!(res["restartRequired"], false);
        assert_eq!(res["liveApplied"], json!(["pairTtlMinutes"]));
        assert_eq!(
            std::fs::read_to_string(&app.config_path).unwrap(),
            flat,
            "read-only home must not migrate/write the file"
        );
        assert_eq!(app.runtime_snapshot().config.pair_ttl_minutes, 42);
        assert_eq!(res["view"]["state"], "in-sync");
        assert_eq!(res["view"]["revision"], rev);
        assert_eq!(res["view"]["activeRevision"], rev);
        std::fs::remove_dir_all(&dir).ok();
    }
