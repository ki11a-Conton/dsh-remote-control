//! Kernel admin config API: sanitized views, validated writes, apply.
//!
//! Every write runs under `App.config_lock`: re-read disk, verify
//! `baseRevision`, validate strictly, patch only the requested fields, write
//! atomically, then swap the runtime snapshot only when no restart-only field
//! differs (all-or-nothing; otherwise the new kernel loads the whole file).

use crate::config::Config;
use crate::config_store::{
    self, access_meta, changed_fields, commit_patch, is_digits6, lan_access, pending_fields,
    restart_field_diff, DocBase, DiskKind, ParseError, StoreError, EDITABLE_FIELDS, RESTART_FIELDS,
};
use crate::App;
use http::StatusCode;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

// ---------------------------------------------------------------------------
// response helpers
// ---------------------------------------------------------------------------

pub(crate) fn api_error(
    status: StatusCode,
    code: &str,
    message: &str,
    field: Option<&str>,
    reason: Option<&str>,
    details: Option<Value>,
    config: Option<Value>,
) -> (StatusCode, Value) {
    let mut error = Map::new();
    error.insert("code".to_string(), Value::String(code.to_string()));
    error.insert("message".to_string(), Value::String(message.to_string()));
    if let Some(f) = field {
        error.insert("field".to_string(), Value::String(f.to_string()));
    }
    if let Some(r) = reason {
        error.insert("reason".to_string(), Value::String(r.to_string()));
    }
    if let Some(d) = details {
        error.insert("details".to_string(), d);
    }
    let mut body = Map::new();
    body.insert("ok".to_string(), Value::Bool(false));
    body.insert("error".to_string(), Value::Object(error));
    if let Some(cfg) = config {
        body.insert("config".to_string(), cfg);
    }
    (status, Value::Object(body))
}

fn validation_error(field: &str, reason: &str, message: &str) -> (StatusCode, Value) {
    api_error(
        StatusCode::BAD_REQUEST,
        "validation-failed",
        message,
        Some(field),
        Some(reason),
        None,
        None,
    )
}

fn bad_request(message: &str) -> (StatusCode, Value) {
    api_error(StatusCode::BAD_REQUEST, "bad-request", message, None, None, None, None)
}

fn invalid_doc_error(pe: &ParseError, config: Option<Value>) -> (StatusCode, Value) {
    api_error(
        StatusCode::UNPROCESSABLE_ENTITY,
        "config-invalid",
        "配置文件格式错误；原文件未被修改",
        None,
        None,
        Some(json!({
            "line": pe.line,
            "column": pe.column,
            "message": pe.message,
            "parseError": pe,
        })),
        config,
    )
}

fn conflict_error(app: &App) -> (StatusCode, Value) {
    let view = crate::config_store::config_view(app);
    let details = json!({
        "revision": view["revision"],
        "state": view["state"],
        "pendingFields": view["pendingFields"],
    });
    api_error(
        StatusCode::CONFLICT,
        "config-conflict",
        "配置文件已在外部修改，请重新载入后再保存",
        None,
        None,
        Some(details),
        Some(view),
    )
}

fn read_only_error(app: &App) -> (StatusCode, Value) {
    let view = crate::config_store::config_view(app);
    api_error(
        StatusCode::CONFLICT,
        "config-readonly",
        "配置目录不可写",
        None,
        None,
        Some(json!({ "configPath": app.config_path.to_string_lossy() })),
        Some(view),
    )
}

fn write_failed_error(app: &App, message: &str) -> (StatusCode, Value) {
    app.writable
        .store(config_store::probe_writable(&app.config_path), Ordering::SeqCst);
    let view = crate::config_store::config_view(app);
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "write-failed",
        "写入配置文件失败",
        None,
        None,
        Some(json!({ "reason": message })),
        Some(view),
    )
}

/// Re-probe after a write failure so a transient lock/read-only window is not
/// cached forever.
fn mark_write_failure(app: &App) {
    app.writable
        .store(config_store::probe_writable(&app.config_path), Ordering::SeqCst);
}

/// Cache a false writable result only until the next attempt; re-probing lets
/// a directory whose permissions were fixed recover without a kernel restart.
fn ensure_writable(app: &App) -> bool {
    if app.writable.load(Ordering::SeqCst) {
        return true;
    }
    let probed = config_store::probe_writable(&app.config_path);
    app.writable.store(probed, Ordering::SeqCst);
    probed
}

fn semantic_error(e: &config_store::SemanticError, config: Option<Value>) -> (StatusCode, Value) {
    let message = format!("{}: {}", e.field, e.message);
    api_error(
        StatusCode::UNPROCESSABLE_ENTITY,
        "config-invalid",
        "配置字段校验失败；原文件未被修改",
        Some(e.field),
        Some("invalid"),
        Some(json!({
            "field": e.field,
            "message": e.message,
            "parseError": {"line": 1, "column": 1, "message": message},
        })),
        config,
    )
}

/// Shared StoreError -> HTTP error mapping for every write path.
fn store_error_response(app: &App, err: StoreError) -> (StatusCode, Value) {
    match err {
        StoreError::Invalid(pe) => invalid_doc_error(&pe, Some(config_store::config_view(app))),
        StoreError::Semantic(e) => semantic_error(&e, Some(config_store::config_view(app))),
        StoreError::Conflict { .. } => conflict_error(app),
        StoreError::Missing => api_error(
            StatusCode::CONFLICT,
            "config-missing",
            "配置文件不存在",
            None,
            None,
            Some(json!({ "state": "missing" })),
            Some(config_store::config_view(app)),
        ),
        StoreError::ReadOnly => {
            mark_write_failure(app);
            read_only_error(app)
        }
        StoreError::WriteFailed(msg) => write_failed_error(app, &msg),
    }
}

fn ok_write_with(
    extra: Value,
    changed: bool,
    restart_required: bool,
    restart_fields: Vec<String>,
    live_applied: Vec<String>,
    view: Value,
) -> (StatusCode, Value) {
    let mut body = json!({
        "ok": true,
        "changed": changed,
        "restartRequired": restart_required,
        "restartFields": restart_fields,
        "liveApplied": live_applied,
        "view": view,
        "config": view,
    });
    if let (Some(target), Value::Object(extra_map)) = (body.as_object_mut(), extra) {
        for (k, v) in extra_map {
            target.insert(k, v);
        }
    }
    (StatusCode::OK, body)
}

fn ok_write(
    changed: bool,
    restart_required: bool,
    restart_fields: Vec<String>,
    live_applied: Vec<String>,
    view: Value,
) -> (StatusCode, Value) {
    ok_write_with(json!({}), changed, restart_required, restart_fields, live_applied, view)
}

fn parse_object(body: &[u8]) -> Result<Map<String, Value>, (StatusCode, Value)> {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(bad_request("请求体必须是 JSON 对象")),
        Err(_) => Err(api_error(
            StatusCode::BAD_REQUEST,
            "bad-json",
            "请求体不是合法 JSON",
            None,
            None,
            None,
            None,
        )),
    }
}

fn reject_extra_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), (StatusCode, Value)> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "bad-request",
                "请求包含不支持的字段",
                Some(&key.chars().take(64).collect::<String>()),
                None,
                None,
                None,
            ));
        }
    }
    Ok(())
}

fn parse_base_revision(obj: &Map<String, Value>) -> Result<String, (StatusCode, Value)> {
    match obj.get("baseRevision").and_then(|v| v.as_str()) {
        Some(v) if !v.is_empty() => Ok(v.to_string()),
        _ => Err(api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "baseRevision 必填",
            Some("baseRevision"),
            Some("type"),
            None,
            None,
        )),
    }
}

fn parse_confirm(value: Option<&Value>) -> Result<Vec<String>, (StatusCode, Value)> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let Some(items) = value.as_array() else {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "confirm 必须是字符串数组",
            Some("confirm"),
            Some("type"),
            None,
            None,
        ));
    };
    let mut out = Vec::new();
    for item in items {
        match item.as_str() {
            Some(s) => out.push(s.to_string()),
            None => {
                return Err(api_error(
                    StatusCode::BAD_REQUEST,
                    "bad-request",
                    "confirm 必须是字符串数组",
                    Some("confirm"),
                    Some("type"),
                    None,
                    None,
                ))
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

fn int_range(value: &Value, min: u64, max: u64, label: &str) -> Result<u64, (&'static str, String)> {
    match value {
        Value::Number(n) => match n.as_u64() {
            Some(v) if v >= min && v <= max => Ok(v),
            Some(_) => Err(("range", format!("{label}必须是 {min}–{max} 的整数"))),
            None => {
                if n.as_i64().is_some() {
                    Err(("range", format!("{label}必须是 {min}–{max} 的整数")))
                } else {
                    Err(("type", format!("{label}必须是整数")))
                }
            }
        },
        _ => Err(("type", format!("{label}必须是整数"))),
    }
}

fn validate_public_base_urls(value: &Value) -> Result<Vec<String>, (&'static str, String)> {
    let Value::Array(items) = value else {
        return Err(("type", "公网入口必须是数组".to_string()));
    };
    if items.len() > 16 {
        return Err(("too-many", "公网入口最多 16 项".to_string()));
    }
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let Value::String(raw) = item else {
            return Err(("type", "公网入口必须是字符串数组".to_string()));
        };
        if raw.chars().count() > 2048 {
            return Err(("too-long", "公网入口地址过长".to_string()));
        }
        let Some(normalized) = crate::config::normalize_public_base_url(raw) else {
            return Err(("format", "公网入口必须是 http:// 或 https:// 开头的完整地址".to_string()));
        };
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Ok(out)
}

fn validate_public_labels(value: &Value) -> Result<HashMap<String, String>, (&'static str, String)> {
    let Value::Object(obj) = value else {
        return Err(("type", "显示名称必须是对象".to_string()));
    };
    if obj.len() > 32 {
        return Err(("too-many", "显示名称最多 32 项".to_string()));
    }
    let mut out = HashMap::new();
    for (raw_key, raw_val) in obj {
        let untruncated = raw_key
            .trim()
            .trim_start_matches("*.")
            .trim_end_matches('.')
            .to_lowercase();
        if untruncated.chars().count() > 253 {
            return Err(("too-long", "显示名称的主机名最多 253 个字符".to_string()));
        }
        let key = crate::config::normalize_public_label_key(raw_key);
        let valid_key = !key.is_empty()
            && !key.trim_matches('.').is_empty()
            && key
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_'));
        if !valid_key {
            return Err(("format", "显示名称的主机名不合法".to_string()));
        }
        let Value::String(raw_label) = raw_val else {
            return Err(("type", "显示名称必须是字符串".to_string()));
        };
        let label = raw_label.trim();
        if label.is_empty() {
            return Err(("format", "显示名称不能为空".to_string()));
        }
        if label.chars().count() > 64 {
            return Err(("too-long", "显示名称最多 64 个字符".to_string()));
        }
        out.insert(key, label.to_string());
    }
    Ok(out)
}

fn vres<T>(field: &str, result: Result<T, (&'static str, String)>) -> Result<T, (StatusCode, Value)> {
    result.map_err(|(reason, message)| validation_error(field, reason, &message))
}

#[derive(Default)]
struct PatchSpec {
    bind: Option<Vec<String>>,
    port: Option<u16>,
    access_code_enabled: Option<bool>,
    pair_ttl_minutes: Option<u32>,
    device_max_age_days: Option<u32>,
    public_base_urls: Option<Vec<String>>,
    public_labels: Option<HashMap<String, String>>,
}

fn validate_bool(value: &Value, label: &str) -> Result<bool, (&'static str, String)> {
    match value.as_bool() {
        Some(b) => Ok(b),
        None => Err(("type", format!("{label}必须是布尔值"))),
    }
}

fn validate_changes(
    changes: &Map<String, Value>,
    base_cfg: &Config,
) -> Result<PatchSpec, (StatusCode, Value)> {
    let mut spec = PatchSpec::default();
    for (key, value) in changes {
        if !EDITABLE_FIELDS.contains(&key.as_str()) {
            let message = match key.as_str() {
                "accessCode" => "accessCode 只能通过 /access-code 修改",
                "keepAwake" => "keepAwake 只能通过 /keep-awake 修改",
                _ => "该字段不支持在面板修改",
            };
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "field-not-editable",
                message,
                Some(key),
                None,
                None,
                None,
            ));
        }
        match key.as_str() {
            "lanAccess" => {
                let Some(s) = value.as_str() else {
                    return Err(validation_error("lanAccess", "type", "lanAccess 必须是字符串"));
                };
                if s != "auto" && s != "loopback" {
                    return Err(validation_error(
                        "lanAccess",
                        "not-allowed-value",
                        "lanAccess 只能是 auto 或 loopback",
                    ));
                }
                if lan_access(base_cfg) == "custom" {
                    return Err(validation_error(
                        "lanAccess",
                        "cross-field",
                        "当前 bind 为自定义配置，无法通过 lanAccess 修改",
                    ));
                }
                spec.bind = Some(if s == "auto" {
                    vec!["auto".to_string()]
                } else {
                    vec!["127.0.0.1".to_string()]
                });
            }
            "port" => {
                let n = vres("port", int_range(value, 1, 65535, "端口"))?;
                spec.port = Some(n as u16);
            }
            "accessCodeEnabled" => {
                spec.access_code_enabled = Some(vres("accessCodeEnabled", validate_bool(value, "访问码登录"))?);
            }
            "pairTtlMinutes" => {
                let n = vres("pairTtlMinutes", int_range(value, 1, 10080, "二维码有效期"))?;
                spec.pair_ttl_minutes = Some(n as u32);
            }
            "deviceMaxAgeDays" => {
                let n = vres("deviceMaxAgeDays", int_range(value, 1, 3650, "设备登录有效期"))?;
                spec.device_max_age_days = Some(n as u32);
            }
            "publicBaseUrls" => {
                spec.public_base_urls = Some(vres("publicBaseUrls", validate_public_base_urls(value))?);
            }
            "publicLabels" => {
                spec.public_labels = Some(vres("publicLabels", validate_public_labels(value))?);
            }
            _ => unreachable!("whitelist checked above"),
        }
    }
    Ok(spec)
}

fn json_str_vec(items: &[&str]) -> Value {
    Value::Array(items.iter().map(|s| Value::String((*s).to_string())).collect())
}

fn json_labels(map: &HashMap<String, String>) -> Value {
    let mut out = Map::new();
    for (k, v) in map {
        out.insert(k.clone(), Value::String(v.clone()));
    }
    Value::Object(out)
}

fn live_changed(old: &Config, new: &Config) -> Vec<String> {
    changed_fields(old, new)
        .into_iter()
        .filter(|f| !RESTART_FIELDS.contains(f))
        .map(String::from)
        .collect()
}

/// A kernel that started in admin-only safe mode has no remote listener; any
/// successful repair of the config file must make the controller restart the
/// core (even when the repaired file matches the defaults) to leave safe mode.
fn restart_for_safe_mode(app: &App, mut restart_fields: Vec<String>) -> Vec<String> {
    if app.invalid_mode && !restart_fields.iter().any(|f| f == "enabled") {
        restart_fields.push("enabled".to_string());
    }
    restart_fields
}

/// Impactful changes are judged on what will actually take effect: the final
/// merged config compared with the running snapshot. This includes external
/// pending fields the save would otherwise apply/restart without confirmation.
fn required_confirmations(proposed: &Config, running: &Config, lan_access_requested: bool) -> Vec<&'static str> {
    let changed = changed_fields(running, proposed);
    let has = |field: &str| changed.iter().any(|c| *c == field);
    let mut required = Vec::new();
    if has("bind") {
        required.push(if lan_access_requested { "lanAccess" } else { "bind" });
    }
    if has("port") {
        required.push("port");
    }
    if has("enabled") {
        required.push("enabled");
    }
    if has("allowPublicAccessCode") && proposed.allow_public_access_code && !running.allow_public_access_code {
        required.push("allowPublicAccessCode");
    }
    if has("accessCodeEnabled") && !proposed.access_code_enabled && running.access_code_enabled {
        required.push("accessCodeEnabled");
    }
    if has("deviceMaxAgeDays") && proposed.device_max_age_days < running.device_max_age_days {
        required.push("deviceMaxAgeDays");
    }
    required
}

fn missing_confirms(required: &[&str], confirm: &[String]) -> Vec<String> {
    required
        .iter()
        .filter(|field| !confirm.iter().any(|c| c == **field))
        .map(|field| (*field).to_string())
        .collect()
}

fn confirmation_required(fields: Vec<String>) -> (StatusCode, Value) {
    api_error(
        StatusCode::BAD_REQUEST,
        "confirmation-required",
        "本次更改需要确认",
        None,
        Some("confirmation-required"),
        Some(json!({ "fields": fields })),
        None,
    )
}

fn disk_matches_revision(path: &std::path::Path, revision: &str) -> bool {
    config_store::read_disk(path).revision() == revision
}

/// Shared read-side base resolution for POST /config and /access-code.
fn load_base_for_write(
    app: &App,
    disk: &config_store::DiskRead,
    base_revision: &str,
) -> Result<(DocBase, bool), (StatusCode, Value)> {
    match &disk.kind {
        DiskKind::Invalid(pe) => Err(invalid_doc_error(pe, Some(config_store::config_view(app)))),
        DiskKind::Missing => {
            if base_revision != "missing" {
                return Err(conflict_error(app));
            }
            let raw = app.runtime_snapshot().active_raw_bytes.as_ref().clone();
            Ok((DocBase::Missing(raw), true))
        }
        DiskKind::Valid(doc) => {
            if base_revision != doc.revision {
                return Err(conflict_error(app));
            }
            Ok((DocBase::Existing(doc.clone()), false))
        }
    }
}

// ---------------------------------------------------------------------------
// GET /config
// ---------------------------------------------------------------------------

pub(crate) fn get_config(app: &App) -> (StatusCode, Value) {
    // Serialize with writers so revision/pendingFields describe one instant.
    // No side effects: never rotates the pair token or writes state.
    let _guard = app.config_lock.lock().unwrap();
    (StatusCode::OK, crate::config_store::config_view(app))
}

// ---------------------------------------------------------------------------
// POST /config
// ---------------------------------------------------------------------------

pub(crate) fn post_config(app: &App, body: &[u8]) -> (StatusCode, Value) {
    let obj = match parse_object(body) {
        Ok(o) => o,
        Err(e) => return e,
    };
    if let Err(e) = reject_extra_keys(&obj, &["baseRevision", "changes", "confirm"]) {
        return e;
    }
    let base_revision = match parse_base_revision(&obj) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Some(changes) = obj.get("changes").and_then(|v| v.as_object()) else {
        return bad_request("changes 必须是非空对象");
    };
    if changes.is_empty() {
        return bad_request("changes 必须是非空对象");
    }
    let confirm = match parse_confirm(obj.get("confirm")) {
        Ok(v) => v,
        Err(e) => return e,
    };

    let _guard = app.config_lock.lock().unwrap();
    let disk = config_store::read_disk(&app.config_path);
    let (base, is_missing) = match load_base_for_write(app, &disk, &base_revision) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let base_cfg = match base.base_config() {
        Ok(c) => c,
        Err(StoreError::Invalid(pe)) => return invalid_doc_error(&pe, None),
        Err(e) => return store_error_response(app, e),
    };
    if !ensure_writable(app) {
        return read_only_error(app);
    }

    let spec = match validate_changes(changes, &base_cfg) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let snap = app.runtime_snapshot();

    // Effective changes are decided on normalized values against the disk.
    let mut patches: Vec<(String, Value)> = Vec::new();
    let mut eff_changed: Vec<&'static str> = Vec::new();
    let mut proposed = base_cfg.clone();
    if let Some(bind) = &spec.bind {
        if *bind != proposed.bind {
            patches.push(("bind".to_string(), json_str_vec(&bind.iter().map(String::as_str).collect::<Vec<_>>())));
            eff_changed.push("bind");
            proposed.bind = bind.clone();
        }
    }
    if let Some(port) = spec.port {
        if port != proposed.port {
            patches.push(("port".to_string(), json!(port)));
            eff_changed.push("port");
            proposed.port = port;
        }
    }
    if let Some(enabled) = spec.access_code_enabled {
        if enabled != proposed.access_code_enabled {
            patches.push(("accessCodeEnabled".to_string(), json!(enabled)));
            eff_changed.push("accessCodeEnabled");
            proposed.access_code_enabled = enabled;
        }
    }
    if let Some(ttl) = spec.pair_ttl_minutes {
        if ttl != proposed.pair_ttl_minutes {
            patches.push(("pairTtlMinutes".to_string(), json!(ttl)));
            eff_changed.push("pairTtlMinutes");
            proposed.pair_ttl_minutes = ttl;
        }
    }
    if let Some(days) = spec.device_max_age_days {
        if days != proposed.device_max_age_days {
            patches.push(("deviceMaxAgeDays".to_string(), json!(days)));
            eff_changed.push("deviceMaxAgeDays");
            proposed.device_max_age_days = days;
        }
    }
    if let Some(urls) = &spec.public_base_urls {
        if *urls != proposed.public_base_urls {
            patches.push(("publicBaseUrls".to_string(), json!(urls)));
            eff_changed.push("publicBaseUrls");
            proposed.public_base_urls = urls.clone();
        }
    }
    if let Some(labels) = &spec.public_labels {
        if *labels != proposed.public_labels {
            patches.push(("publicLabels".to_string(), json_labels(labels)));
            eff_changed.push("publicLabels");
            proposed.public_labels = labels.clone();
        }
    }
    // Enabling access-code login with no code generates one on the spot.
    if proposed.access_code_enabled && proposed.access_code.trim().is_empty() {
        let code = crate::config::random_digits6();
        proposed.access_code = code.clone();
        patches.push(("accessCode".to_string(), Value::String(code)));
        eff_changed.push("accessCode");
    }

    // Shared semantic validation of the merged candidate: a hand-edited
    // invalid upstream/bind on disk is rejected before any write or restart.
    if let Err(e) = config_store::validate_effective(&proposed) {
        return semantic_error(&e, Some(config_store::config_view(app)));
    }
    if eff_changed.is_empty() && !is_missing {
        let view = config_store::config_view(app);
        if app.invalid_mode {
            return ok_write(false, true, vec!["enabled".to_string()], Vec::new(), view);
        }
        return ok_write(false, false, Vec::new(), Vec::new(), view);
    }
    // Impactful changes are judged on the merged config vs the running
    // snapshot so externally pending impact fields cannot be applied silently.
    let required = required_confirmations(&proposed, &snap.config, changes.contains_key("lanAccess"));
    let missing = missing_confirms(&required, &confirm);
    if !missing.is_empty() {
        return confirmation_required(missing);
    }

        let result = match commit_patch(&app.paths.backups(), &app.config_path, base, &patches) {
        Ok(r) => r,
        Err(e) => return store_error_response(app, e),
    };
    if !result.changed {
        let view = config_store::config_view(app);
        if app.invalid_mode {
            return ok_write(false, true, vec!["enabled".to_string()], Vec::new(), view);
        }
        return ok_write(false, false, Vec::new(), Vec::new(), view);
    }

    let restart_fields = restart_for_safe_mode(app, restart_field_diff(&snap.config, &result.config));
    let mut live_applied: Vec<String> = Vec::new();
    let mut reconcile_to: Option<bool> = None;
    if restart_fields.is_empty() {
        // CAS: never install a snapshot if another writer changed the file
        // between our write and the swap.
        if !disk_matches_revision(&app.config_path, &result.revision) {
            return conflict_error(app);
        }
        let override_active = app.keep_awake_override_active.load(Ordering::SeqCst);
        let new_config = effective_after_write(&result.config, &snap.config, override_active);
        live_applied = live_changed(&snap.config, &new_config);
        if new_config.keep_awake != snap.config.keep_awake {
            reconcile_to = Some(new_config.keep_awake);
        }
        config_store::install_runtime(
            app,
            new_config,
            result.revision.clone(),
            Arc::new(result.raw_bytes.clone()),
        );
    }
    let view = config_store::config_view(app);
    drop(_guard);
    if let Some(want) = reconcile_to {
        app.power.reconcile_lease(want);
    }
    ok_write(
        true,
        !restart_fields.is_empty(),
        restart_fields,
        live_applied,
        view,
    )
}

/// When a keep-awake override is still the effective value (read-only home),
/// keep it on top of an otherwise live-swapped snapshot.
fn effective_after_write(written: &Config, running: &Config, override_active: bool) -> Config {
    let mut cfg = written.clone();
    if override_active {
        cfg.keep_awake = running.keep_awake;
    }
    cfg
}

// ---------------------------------------------------------------------------
// POST /config/apply
// ---------------------------------------------------------------------------

pub(crate) fn post_config_apply(app: &App, body: &[u8]) -> (StatusCode, Value) {
    let obj = match parse_object(body) {
        Ok(o) => o,
        Err(e) => return e,
    };
    if let Err(e) = reject_extra_keys(&obj, &["baseRevision", "confirm"]) {
        return e;
    }
    let base_revision = match parse_base_revision(&obj) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let confirm = match parse_confirm(obj.get("confirm")) {
        Ok(v) => v,
        Err(e) => return e,
    };

    let _guard = app.config_lock.lock().unwrap();
    let disk = config_store::read_disk(&app.config_path);
    let doc = match &disk.kind {
        DiskKind::Missing => {
            let view = config_store::config_view(app);
            return api_error(
                StatusCode::CONFLICT,
                "config-missing",
                "配置文件不存在",
                None,
                None,
                Some(json!({ "state": "missing" })),
                Some(view),
            );
        }
        DiskKind::Invalid(pe) => {
            let view = config_store::config_view(app);
            return invalid_doc_error(pe, Some(view));
        }
        DiskKind::Valid(doc) => {
            if base_revision != doc.revision {
                return conflict_error(app);
            }
            doc.clone()
        }
    };

    // Shared semantic validation of every field the kernel consumes (upstream
    // http+host, bind literals, ...) before confirm / diff / swap.
    if let Err(e) = config_store::validate_effective(&doc.config) {
        return semantic_error(&e, Some(config_store::config_view(app)));
    }

    let snap = app.runtime_snapshot();
    let override_active = app.keep_awake_override_active.load(Ordering::SeqCst);
    let diff = pending_fields(&doc.config, &snap.config, override_active);
    if diff.is_empty() {
        let view = config_store::config_view(app);
        if app.invalid_mode {
            return ok_write(false, true, vec!["enabled".to_string()], Vec::new(), view);
        }
        return ok_write(false, false, Vec::new(), Vec::new(), view);
    }

    let required = required_confirmations(&doc.config, &snap.config, false);
    let missing = missing_confirms(&required, &confirm);
    if !missing.is_empty() {
        return confirmation_required(missing);
    }

    // A writable home generates a missing access code while applying an
    // enabled-but-empty hand edit (same rule as startup/save). A read-only
    // home never writes and never invents an unpersistable code. Legacy flat /
    // aliased / BOM docs are canonicalized (backup kept) only when writable.
    let writable = app.writable.load(Ordering::SeqCst);
    let mut new_revision = doc.revision.clone();
    let mut new_raw = doc.raw_bytes.clone();
    let mut new_config_disk = doc.config.clone();
    let needs_code = doc.config.access_code_enabled && doc.config.access_code.trim().is_empty();
    if writable && needs_code {
        let code = crate::config::random_digits6();
            match commit_patch(
                &app.paths.backups(),
                &app.config_path,
                DocBase::Existing(doc.clone()),
                &[("accessCode".to_string(), Value::String(code))],
            ) {
            Ok(res) => {
                new_revision = res.revision;
                new_raw = res.raw_bytes;
                new_config_disk = res.config;
            }
            Err(e) => return store_error_response(app, e),
        }
    } else if writable {
        match config_store::canonicalize_for_apply(&app.paths.backups(), &app.config_path, &doc) {
            Ok(Some(res)) => {
                new_revision = res.revision;
                new_raw = res.raw_bytes;
                new_config_disk = res.config;
            }
            Ok(None) => {}
            Err(e) => return store_error_response(app, e),
        }
    }

    let restart_fields = restart_for_safe_mode(app, restart_field_diff(&snap.config, &new_config_disk));
    if !restart_fields.is_empty() {
        // All-or-nothing: do not swap any live field early; the restarted
        // kernel loads the whole file (and failed restarts roll it back).
        let view = config_store::config_view(app);
        return ok_write(true, true, restart_fields, Vec::new(), view);
    }

    if !disk_matches_revision(&app.config_path, &new_revision) {
        return conflict_error(app);
    }
    let new_config = effective_after_write(&new_config_disk, &snap.config, override_active);
    let live_applied = live_changed(&snap.config, &new_config);
    let reconcile_to = if new_config.keep_awake != snap.config.keep_awake {
        Some(new_config.keep_awake)
    } else {
        None
    };
    config_store::install_runtime(app, new_config, new_revision, Arc::new(new_raw));
    let view = config_store::config_view(app);
    drop(_guard);
    if let Some(want) = reconcile_to {
        app.power.reconcile_lease(want);
    }
    ok_write(true, false, Vec::new(), live_applied, view)
}

// ---------------------------------------------------------------------------
// POST /access-code
// ---------------------------------------------------------------------------

pub(crate) fn post_access_code(app: &App, body: &[u8]) -> (StatusCode, Value) {
    let obj = match parse_object(body) {
        Ok(o) => o,
        Err(e) => return e,
    };
    if let Err(e) = reject_extra_keys(&obj, &["baseRevision", "action", "value", "confirm"]) {
        return e;
    }
    let base_revision = match parse_base_revision(&obj) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let confirm = match parse_confirm(obj.get("confirm")) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let action = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
    if action != "regenerate" && action != "set" {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "action 必须是 regenerate 或 set",
            Some("action"),
            None,
            None,
            None,
        );
    }
    let requested_code: Option<String> = if action == "set" {
        match obj.get("value").and_then(|v| v.as_str()) {
            Some(v) if is_digits6(v) => Some(v.to_string()),
            _ => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "access-code-invalid",
                    "访问码必须是 6 位数字",
                    Some("value"),
                    Some("format"),
                    None,
                    None,
                )
            }
        }
    } else {
        None
    };

    let _guard = app.config_lock.lock().unwrap();
    let disk = config_store::read_disk(&app.config_path);
    let (base, is_missing) = match load_base_for_write(app, &disk, &base_revision) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let base_cfg = match base.base_config() {
        Ok(c) => c,
        Err(StoreError::Invalid(pe)) => return invalid_doc_error(&pe, None),
        Err(e) => return store_error_response(app, e),
    };
    if !ensure_writable(app) {
        return read_only_error(app);
    }
    let current = base_cfg.access_code.trim().to_string();
    let new_code = match requested_code {
        Some(code) => code,
        None => loop {
            let candidate = crate::config::random_digits6();
            if candidate != current {
                break candidate;
            }
        },
    };
    if new_code == current && !is_missing {
        let view = config_store::config_view(app);
        let restart_fields = if app.invalid_mode {
            vec!["enabled".to_string()]
        } else {
            Vec::new()
        };
        return (
            StatusCode::OK,
            json!({
                "ok": true,
                "changed": false,
                "restartRequired": !restart_fields.is_empty(),
                "restartFields": restart_fields,
                "liveApplied": [],
                "accessCode": access_meta(&base_cfg),
                "view": view,
                "config": view,
            }),
        );
    }

    let snap = app.runtime_snapshot();
    let mut proposed = base_cfg.clone();
    proposed.access_code = new_code.clone();
    if let Err(e) = config_store::validate_effective(&proposed) {
        return semantic_error(&e, Some(config_store::config_view(app)));
    }
    // Pending external impact fields would be applied/restarted by this write;
    // require explicit confirm[] for them (same rule as POST /config & apply).
    let required = required_confirmations(&proposed, &snap.config, false);
    let missing = missing_confirms(&required, &confirm);
    if !missing.is_empty() {
        return confirmation_required(missing);
    }
        let result = match commit_patch(
            &app.paths.backups(),
            &app.config_path,
            base,
            &[("accessCode".to_string(), Value::String(new_code))],
        ) {
        Ok(r) => r,
        Err(e) => return store_error_response(app, e),
    };
    let meta = access_meta(&result.config);
    if !result.changed {
        let view = config_store::config_view(app);
        let restart_fields = if app.invalid_mode {
            vec!["enabled".to_string()]
        } else {
            Vec::new()
        };
        return ok_write_with(
            json!({ "accessCode": meta }),
            false,
            !restart_fields.is_empty(),
            restart_fields,
            Vec::new(),
            view,
        );
    }

    let restart_fields = restart_for_safe_mode(app, restart_field_diff(&snap.config, &result.config));
    let mut live_applied: Vec<String> = Vec::new();
    let mut reconcile_to: Option<bool> = None;
    if restart_fields.is_empty() {
        if !disk_matches_revision(&app.config_path, &result.revision) {
            return conflict_error(app);
        }
        let override_active = app.keep_awake_override_active.load(Ordering::SeqCst);
        let new_config = effective_after_write(&result.config, &snap.config, override_active);
        live_applied = live_changed(&snap.config, &new_config);
        if new_config.keep_awake != snap.config.keep_awake {
            reconcile_to = Some(new_config.keep_awake);
        }
        config_store::install_runtime(
            app,
            new_config,
            result.revision.clone(),
            Arc::new(result.raw_bytes.clone()),
        );
    }
    let view = config_store::config_view(app);
    drop(_guard);
    if let Some(want) = reconcile_to {
        app.power.reconcile_lease(want);
    }
    ok_write_with(
        json!({ "accessCode": meta }),
        true,
        !restart_fields.is_empty(),
        restart_fields,
        live_applied,
        view,
    )
}

// ---------------------------------------------------------------------------
// keep-awake persistence (called with power.inner held, then config_lock)
// ---------------------------------------------------------------------------

pub(crate) fn persist_keep_awake(app: &App, want: bool) -> Result<(), String> {
    let _guard = app.config_lock.lock().unwrap();
    let snap = app.runtime_snapshot();
    for attempt in 0..3 {
        let disk = config_store::read_disk(&app.config_path);
        match disk.kind {
            DiskKind::Invalid(pe) => {
                return Err(format!("config-invalid: line {} column {}", pe.line, pe.column))
            }
            DiskKind::Missing => return Err("config-missing".to_string()),
            DiskKind::Valid(doc) => {
                let override_was_active = app.keep_awake_override_active.load(Ordering::SeqCst);
                if doc.config.keep_awake == want {
                    let _ = std::fs::remove_file(&app.override_path);
                    app.keep_awake_override_active.store(false, Ordering::SeqCst);
                    let mut candidate = snap.config.clone();
                    candidate.keep_awake = want;
                    let other_pending = changed_fields(&candidate, &doc.config)
                        .into_iter()
                        .any(|f| f != "keepAwake");
                    let (rev, raw) = if other_pending {
                        (snap.active_revision.clone(), snap.active_raw_bytes.clone())
                    } else {
                        (doc.revision.clone(), Arc::new(doc.raw_bytes.clone()))
                    };
                    if snap.config.keep_awake != want || override_was_active || snap.active_revision != rev {
                        config_store::install_runtime(app, candidate, rev, raw);
                    }
                    return Ok(());
                }
                    match commit_patch(
                        &app.paths.backups(),
                        &app.config_path,
                        DocBase::Existing(doc),
                        &[("keepAwake".to_string(), Value::Bool(want))],
                    ) {
                    Ok(res) => {
                        let _ = std::fs::remove_file(&app.override_path);
                        app.keep_awake_override_active.store(false, Ordering::SeqCst);
                        // Only keepAwake becomes effective. If any other disk
                        // field is still pending (external edit), keep the old
                        // activeRevision so a Node rollback cache never absorbs
                        // unconfirmed external changes.
                        let mut candidate = snap.config.clone();
                        candidate.keep_awake = res.config.keep_awake;
                        let other_pending = changed_fields(&candidate, &res.config)
                            .into_iter()
                            .any(|f| f != "keepAwake");
                        let (rev, raw) = if other_pending {
                            (snap.active_revision.clone(), snap.active_raw_bytes.clone())
                        } else {
                            (res.revision.clone(), Arc::new(res.raw_bytes.clone()))
                        };
                        config_store::install_runtime(app, candidate, rev, raw);
                        return Ok(());
                    }
                    Err(StoreError::ReadOnly) | Err(StoreError::WriteFailed(_)) => {
                        crate::config::write_keep_awake_override(&app.override_path, want)
                            .map_err(|e| format!("write override: {e}"))?;
                        app.keep_awake_override_active.store(true, Ordering::SeqCst);
                        let mut new_cfg = snap.config.clone();
                        new_cfg.keep_awake = want;
                        config_store::install_runtime(
                            app,
                            new_cfg,
                            snap.active_revision.clone(),
                            snap.active_raw_bytes.clone(),
                        );
                        return Ok(());
                    }
                    Err(StoreError::Conflict { .. }) if attempt < 2 => continue,
                    Err(StoreError::Conflict { .. }) => return Err("config-conflict".to_string()),
                    Err(StoreError::Semantic(e)) => {
                        return Err(format!("config-invalid: {}: {}", e.field, e.message))
                    }
                    Err(StoreError::Invalid(pe)) => {
                        return Err(format!("config-invalid: {}", pe.message))
                    }
                    Err(StoreError::Missing) => return Err("config-missing".to_string()),
                }
            }
        }
    }
    Err("config-conflict".to_string())
}

#[cfg(test)]
mod tests;
